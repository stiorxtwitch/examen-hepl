-- =====================================================================
-- StudyFlow · schéma Supabase (à coller dans SQL Editor > Run)
-- Prérequis dashboard : Authentication > Providers > Email > désactiver "Confirm email"
-- (les comptes utilisent un e-mail technique  <pseudo>@studyflow.local  qui n'est jamais envoyé)
-- =====================================================================
create extension if not exists pgcrypto;

-- ---------- PROFILS ----------
create table public.profiles (
  id         uuid primary key references auth.users(id) on delete cascade,
  username   text not null check (username ~ '^[a-z0-9_.-]{3,24}$'),
  created_at timestamptz not null default now()
);
create unique index profiles_username_uq on public.profiles (lower(username));

-- crée le profil automatiquement à l'inscription (pseudo lu dans les métadonnées, revalidé côté base)
create function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, username)
  values (new.id, lower(new.raw_user_meta_data->>'username'));
  return new;
end $$;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------- DONNÉES DE L'APP (tout l'état StudyFlow en JSON) ----------
create table public.user_data (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  data       jsonb not null default '{}'::jsonb,
  rev        integer not null default 1,
  updated_at timestamptz not null default now(),
  constraint user_data_is_object check (jsonb_typeof(data) = 'object'),
  constraint user_data_max_size  check (pg_column_size(data) < 2000000)   -- ~2 Mo max par compte
);

create function public.user_data_guard() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  new.user_id := (select auth.uid());           -- impossible d'écrire pour un autre compte
  if tg_op = 'UPDATE' then
    new.rev := old.rev + 1;
  else
    new.rev := 1;
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger user_data_guard before insert or update on public.user_data
  for each row execute function public.user_data_guard();

-- ---------- DEMANDES DE MOT DE PASSE (lisibles uniquement par l'admin via dashboard) ----------
create table public.reset_requests (
  id         bigint generated always as identity primary key,
  username   text not null,
  created_at timestamptz not null default now(),
  handled    boolean not null default false
);

-- ---------- RLS : tout verrouillé par défaut ----------
alter table public.profiles       enable row level security;
alter table public.user_data      enable row level security;
alter table public.reset_requests enable row level security;
alter table public.profiles       force row level security;
alter table public.user_data      force row level security;

revoke all on public.profiles, public.user_data, public.reset_requests from anon, authenticated;
grant select on public.profiles to authenticated;                              -- pseudo non modifiable
grant select, insert, update, delete on public.user_data to authenticated;
-- reset_requests : aucun accès direct, uniquement via la fonction ci-dessous

create policy profiles_select_own on public.profiles
  for select to authenticated using (id = (select auth.uid()));

create policy user_data_select_own on public.user_data
  for select to authenticated using (user_id = (select auth.uid()));
create policy user_data_insert_own on public.user_data
  for insert to authenticated with check (user_id = (select auth.uid()));
create policy user_data_update_own on public.user_data
  for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy user_data_delete_own on public.user_data
  for delete to authenticated using (user_id = (select auth.uid()));

-- ---------- Demande de changement de mot de passe (anonyme, anti-spam) ----------
create function public.request_password_reset(p_username text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  p_username := lower(trim(p_username));
  if p_username !~ '^[a-z0-9_.-]{3,24}$' then return; end if;
  if exists (select 1 from public.reset_requests
             where username = p_username and created_at > now() - interval '10 minutes') then return; end if;
  if (select count(*) from public.reset_requests where created_at > now() - interval '1 hour') > 50 then return; end if;
  insert into public.reset_requests (username) values (p_username);   -- insère même si le pseudo n'existe pas (pas d'énumération)
end $$;
revoke all on function public.request_password_reset(text) from public;
grant execute on function public.request_password_reset(text) to anon, authenticated;

-- ---------- Index ----------
create index user_data_updated_idx on public.user_data (updated_at desc);

-- =====================================================================
-- ADMIN : réinitialiser un mot de passe (à lancer toi-même après réception du mail)
--   update auth.users
--      set encrypted_password = crypt('NouveauMotDePasseTemporaire1', gen_salt('bf')), updated_at = now()
--    where email = 'pseudo@studyflow.local';
--   update public.reset_requests set handled = true where username = 'pseudo';
-- Voir les demandes en attente :  select * from public.reset_requests where not handled order by created_at;
-- Envoie ensuite le mot de passe temporaire à la personne par un canal privé.
-- =====================================================================
