-- Router allocation. A router with no integrations assigned is shared: it takes calls from every integration
-- (the default, and how every existing router keeps working). A router with integrations assigned is dedicated:
-- it takes calls from those integrations only. An integration marked routers_dedicated_only is refused by
-- shared routers, so only the routers assigned to it record it.
CREATE TABLE router_integrations (
  router_id      BIGINT NOT NULL REFERENCES recorders(id) ON DELETE CASCADE,
  integration_id BIGINT NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  PRIMARY KEY (router_id, integration_id)
);
CREATE INDEX router_integrations_integration ON router_integrations (integration_id);

ALTER TABLE integrations ADD COLUMN routers_dedicated_only BOOLEAN NOT NULL DEFAULT false;
