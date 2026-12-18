-- The router hop (advertised address and SIP port) each recording INVITE arrived from.
-- Live view names the router whose heartbeat address matches. Empty for calls that did not come through a router.
ALTER TABLE recordings ADD COLUMN router_hops TEXT[] NOT NULL DEFAULT '{}';
