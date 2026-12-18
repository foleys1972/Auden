# How To: Onboard a New Technology/System (Metadata Mapping)

This guide explains how to onboard a new recording system (e.g. Cisco, Zoom, Teams, Mobile, Dealerboard) so that:

- Sidecar metadata (XML/JSON) can be ingested.
- Calls can be attributed to a Monitored User.
- Selected metadata fields (e.g. first/last name, date/time, dialed number, line name) can be displayed consistently in the UI.

## 1) Concepts

### 1.1 Technology
A **Technology** represents a monitored system/source type (Cisco, Zoom, Mobile, etc).

Each Technology has a `criteria` JSON object. This acts as the "mapping file".

### 1.2 Folder → Technology
Folders in governance can be tagged with a `technology_id`.

Monitoring jobs linked to a Folder inherit that folder’s `technology_id` so ingestion knows which mapping rules to apply.

### 1.3 Monitored Users + Identifiers
A **Monitored User** is a person you want to track.

A **Monitored User Identifier** links a monitored user to a technology-specific identifier found in metadata:

- `technology_id`
- `external_user_id`

During ingestion, the app matches `(technology_id, external_user_id)` to find the Monitored User.

## 2) Configure a Technology (System Settings)

In **System Settings → Technologies & Mappings**:

- Create a new Technology with a clear name (e.g. `Cisco`, `Zoom`, `Mobile`).
- Set **Active = true**.
- Add/modify `criteria` JSON.

### 2.1 `criteria` format

#### A) User attribution mapping
Use `user_id_fields` to tell the system which metadata field(s) represent the user id.

Example:

```json
{
  "user_id_fields": ["agent_id", "recorded_uid"]
}
```

The ingestion code tries the fields in order until it finds a matching `MonitoredUserIdentifier`.

#### B) Field aliases (normalize vendor naming)
If your metadata uses different naming (e.g. `Agent_ID` vs `agent_id`), configure aliases:

```json
{
  "user_id_fields": ["user_id"],
  "field_aliases": {
    "user_id": "Agent_ID"
  }
}
```

Aliases are case-insensitive.

#### C) Display fields (what to show in UI)
Use `display_fields` to extract specific metadata fields into a stable structure.

Example:

```json
{
  "display_fields": [
    {"key": "first_name", "source": "source_first_name"},
    {"key": "last_name", "source": "source_last_name"},
    {"key": "call_date", "source": "start_time"},
    {"key": "call_time", "source": "start_time"},
    {"key": "dialed_number", "source": "destination_caller_id"},
    {"key": "line_name", "source": "source_name"}
  ]
}
```

During ingestion these are stored on the QA report under:

- `mapped_metadata`: a `{ key: value }` object

## 3) Create Monitored Users

In User Settings (Monitored Users directory):

- Add a user manually OR sync/import from an external AD group membership list.
- Users should be end-dated when they leave the group (no deletions).

## 4) Add Technology-specific Identifiers

For each monitored user, add one or more identifiers for each technology they might appear in.

Example:
- Technology: `Cisco`
- External User ID: `jsikorsky`

## 5) Run ingestion and verify

1. Ensure the monitoring job is linked to a Folder.
2. Ensure the Folder has `technology_id` set.
3. Drop an audio file and its sidecar metadata file in the monitored folder.
4. Verify the resulting QA report includes:
   - `sidecar_metadata`
   - `mapped_metadata` (if configured)
   - `monitored_user` (matched or candidates)

## 6) Recommended initial Technology list

Suggested initial Technology entries:

- Cisco
- Zoom
- Teams
- Mobile
- IPC
- BT Dealerboard
- Speakerbus

You can add more as needed. This list is not enforced; it is configuration.
