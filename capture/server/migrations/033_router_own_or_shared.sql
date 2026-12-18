-- Router allocation is now one rule: an integration with routers of its own (router_integrations) is served only
-- by them; an integration without uses the shared routers (those with no integrations). The separate
-- "dedicated routers only" flag from 032 is no longer needed.
ALTER TABLE integrations DROP COLUMN IF EXISTS routers_dedicated_only;
