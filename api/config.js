// Vercel Serverless Function : expose l'URL et la clé ANON (publique par conception) depuis les variables d'environnement.
// Variables à créer dans Vercel : SUPABASE_URL et SUPABASE_ANON_KEY. N'y mets JAMAIS la clé service_role.
module.exports = (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.status(200).json({ url: process.env.SUPABASE_URL || '', key: process.env.SUPABASE_ANON_KEY || '' });
};
