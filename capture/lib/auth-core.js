const jwt = require('jsonwebtoken');

const JWT_SECRET = () =>
  process.env.JWT_SECRET || process.env.SIPREC_JWT_SECRET || 'dev-only-change-JWT_SECRET';

function signUser(user) {
  return jwt.sign(
    {
      sub: user.id,
      email: user.email,
      orgId: user.org_id,
      role: user.role
    },
    JWT_SECRET(),
    { expiresIn: '12h' }
  );
}

function verifyToken(token) {
  return jwt.verify(token, JWT_SECRET());
}

module.exports = { signUser, verifyToken, JWT_SECRET };
