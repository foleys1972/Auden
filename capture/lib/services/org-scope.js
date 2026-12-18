async function descendantOrgIds(pool, rootId) {
  const { rows } = await pool.query(
    `WITH RECURSIVE subtree AS (
       SELECT id FROM orgs WHERE id = $1
       UNION ALL
       SELECT o.id FROM orgs o INNER JOIN subtree s ON o.parent_id = s.id
     )
     SELECT id FROM subtree`,
    [rootId]
  );
  return rows.map((r) => Number(r.id));
}

async function allowedOrgIdsForUser(pool, user) {
  if (user.role === 'super_admin') {
    const { rows } = await pool.query('SELECT id FROM orgs');
    return rows.map((r) => Number(r.id));
  }
  if (user.role === 'org_admin') {
    return descendantOrgIds(pool, user.orgId);
  }
  return [Number(user.orgId)];
}

module.exports = { descendantOrgIds, allowedOrgIdsForUser };
