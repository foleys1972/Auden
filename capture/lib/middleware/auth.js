const { verifyToken } = require('../auth-core');

function getToken(req) {
  const h = req.get('Authorization');
  if (h && h.startsWith('Bearer ')) return h.slice(7);
  if (req.cookies && req.cookies.siprec_token) return req.cookies.siprec_token;
  return null;
}

function requireAuth(req, res, next) {
  try {
    const t = getToken(req);
    if (!t) return res.status(401).json({ error: 'Authentication required' });
    req.user = verifyToken(t);
    next();
  } catch (e) {
    return res.status(401).json({ error: 'Invalid or expired session' });
  }
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (req.user.role === 'super_admin') return next();
    if (roles.includes(req.user.role)) return next();
    return res.status(403).json({ error: 'Forbidden' });
  };
}

function canAccessOrg(user, orgId) {
  if (user.role === 'super_admin') return true;
  return Number(user.orgId) === Number(orgId);
}

module.exports = { getToken, requireAuth, requireRole, canAccessOrg };
