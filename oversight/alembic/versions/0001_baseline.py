"""Baseline: every table as of the first migrated release.

Databases made before migrations existed were built by create_all at startup,
so some already hold these tables and some lack the newer ones. A table that
is already present is left as it is and gains any index it lacks; a missing
table is created.

Revision ID: 0001_baseline
Revises:
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

import backend.models.base


# revision identifiers, used by Alembic.
revision: str = '0001_baseline'
down_revision: Union[str, None] = None
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


_existing: set[str] = set()


def _create_table(name, *args, **kwargs):
    if name not in _existing:
        op.create_table(name, *args, **kwargs)


def _create_index(name, table, columns, **kwargs):
    # A table that was already there may lack an index: the old startup code
    # added some tables and columns without theirs. Add only what is missing.
    if table in _existing:
        inspector = sa.inspect(op.get_bind())
        if name in {index["name"] for index in inspector.get_indexes(table)}:
            return
        if not set(columns) <= {column["name"] for column in inspector.get_columns(table)}:
            return
    op.create_index(name, table, columns, **kwargs)


def upgrade() -> None:
    _existing.clear()
    _existing.update(sa.inspect(op.get_bind()).get_table_names())
    _create_table('app_settings',
    sa.Column('key', sa.String(length=255), nullable=False),
    sa.Column('value', sa.JSON(), nullable=True),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.PrimaryKeyConstraint('key')
    )
    _create_table('audit_logs',
    sa.Column('method', sa.String(length=16), nullable=False),
    sa.Column('path', sa.String(length=1024), nullable=False),
    sa.Column('status_code', sa.Integer(), nullable=False),
    sa.Column('client_host', sa.String(length=255), nullable=True),
    sa.Column('user_agent', sa.String(length=512), nullable=True),
    sa.Column('query_params', sa.JSON(), nullable=True),
    sa.Column('duration_ms', sa.Integer(), nullable=True),
    sa.Column('error', sa.String(length=2048), nullable=True),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_audit_logs_method'), 'audit_logs', ['method'], unique=False)
    _create_index(op.f('ix_audit_logs_path'), 'audit_logs', ['path'], unique=False)
    _create_index(op.f('ix_audit_logs_status_code'), 'audit_logs', ['status_code'], unique=False)
    _create_table('capture_reviews',
    sa.Column('capture_recording_id', sa.Integer(), nullable=False),
    sa.Column('title', sa.String(length=255), nullable=True),
    sa.Column('party', sa.String(length=255), nullable=True),
    sa.Column('media_type', sa.String(length=32), nullable=True),
    sa.Column('call_start', sa.String(length=64), nullable=True),
    sa.Column('status', sa.String(length=16), nullable=False),
    sa.Column('overall_risk', sa.String(length=32), nullable=True),
    sa.Column('summary', sa.Text(), nullable=True),
    sa.Column('error', sa.Text(), nullable=True),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_capture_reviews_capture_recording_id'), 'capture_reviews', ['capture_recording_id'], unique=True)
    _create_index(op.f('ix_capture_reviews_status'), 'capture_reviews', ['status'], unique=False)
    _create_table('cases',
    sa.Column('title', sa.String(length=255), nullable=False),
    sa.Column('description', sa.Text(), nullable=True),
    sa.Column('status', sa.String(length=32), nullable=False),
    sa.Column('legal_hold', sa.Boolean(), nullable=False),
    sa.Column('created_by', sa.String(length=255), nullable=True),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.PrimaryKeyConstraint('id')
    )
    _create_table('category_settings',
    sa.Column('category_name', sa.String(length=255), nullable=False),
    sa.Column('result_on_match', sa.String(length=8), nullable=False),
    sa.Column('description', sa.String(length=1000), nullable=True),
    sa.Column('active', sa.Boolean(), nullable=False),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_category_settings_category_name'), 'category_settings', ['category_name'], unique=True)
    _create_table('lexicons',
    sa.Column('name', sa.String(length=255), nullable=False),
    sa.Column('phrase', sa.String(length=255), nullable=False),
    sa.Column('category', sa.String(length=128), nullable=True),
    sa.Column('severity', sa.String(length=64), nullable=True),
    sa.Column('description', sa.Text(), nullable=True),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_lexicons_phrase'), 'lexicons', ['phrase'], unique=False)
    _create_table('llm_review_contexts',
    sa.Column('name', sa.Text(), nullable=False),
    sa.Column('description', sa.Text(), nullable=True),
    sa.Column('prompt_template', sa.Text(), nullable=False),
    sa.Column('active', sa.Boolean(), nullable=False),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.PrimaryKeyConstraint('id'),
    sa.UniqueConstraint('name')
    )
    _create_table('monitored_users',
    sa.Column('display_name', sa.String(length=255), nullable=False),
    sa.Column('company_user_id', sa.String(length=255), nullable=True),
    sa.Column('email', sa.String(length=255), nullable=True),
    sa.Column('ad_user_principal_name', sa.String(length=255), nullable=True),
    sa.Column('ad_sam_account_name', sa.String(length=255), nullable=True),
    sa.Column('site_id', sa.String(length=36), nullable=True),
    sa.Column('organisation_id', sa.String(length=36), nullable=True),
    sa.Column('folder_id', sa.String(length=36), nullable=True),
    sa.Column('active', sa.Boolean(), nullable=False),
    sa.Column('end_dated_at', sa.DateTime(timezone=True), nullable=True),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_monitored_users_ad_sam_account_name'), 'monitored_users', ['ad_sam_account_name'], unique=False)
    _create_index(op.f('ix_monitored_users_ad_user_principal_name'), 'monitored_users', ['ad_user_principal_name'], unique=False)
    _create_index(op.f('ix_monitored_users_company_user_id'), 'monitored_users', ['company_user_id'], unique=False)
    _create_index(op.f('ix_monitored_users_email'), 'monitored_users', ['email'], unique=False)
    _create_index(op.f('ix_monitored_users_folder_id'), 'monitored_users', ['folder_id'], unique=False)
    _create_index(op.f('ix_monitored_users_organisation_id'), 'monitored_users', ['organisation_id'], unique=False)
    _create_index(op.f('ix_monitored_users_site_id'), 'monitored_users', ['site_id'], unique=False)
    _create_table('recordings',
    sa.Column('project_id', sa.String(length=36), nullable=True),
    sa.Column('uploader_id', sa.String(length=36), nullable=True),
    sa.Column('original_filename', sa.String(length=255), nullable=False),
    sa.Column('storage_uri', sa.String(length=1024), nullable=False),
    sa.Column('source_format', sa.String(length=32), nullable=False),
    sa.Column('mime_type', sa.String(length=128), nullable=True),
    sa.Column('duration_seconds', sa.Integer(), nullable=True),
    sa.Column('status', sa.String(length=32), nullable=False),
    sa.Column('extra', sa.JSON(), nullable=True),
    sa.Column('uploaded_at', sa.DateTime(timezone=True), nullable=False),
    sa.Column('legal_hold', sa.Boolean(), nullable=False),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_recordings_legal_hold'), 'recordings', ['legal_hold'], unique=False)
    _create_table('sites',
    sa.Column('name', sa.String(length=255), nullable=False),
    sa.Column('retention_days', sa.Integer(), nullable=True),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_sites_name'), 'sites', ['name'], unique=True)
    _create_table('technologies',
    sa.Column('name', sa.String(length=255), nullable=False),
    sa.Column('description', sa.Text(), nullable=True),
    sa.Column('active', sa.Boolean(), nullable=False),
    sa.Column('criteria', sa.JSON(), nullable=True),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_technologies_name'), 'technologies', ['name'], unique=True)
    _create_table('alerts',
    sa.Column('alert_type', sa.String(length=64), nullable=False),
    sa.Column('severity', sa.String(length=16), nullable=False),
    sa.Column('monitoring_job_id', sa.String(length=36), nullable=True),
    sa.Column('monitoring_job_name', sa.String(length=255), nullable=True),
    sa.Column('job_type', sa.String(length=32), nullable=True),
    sa.Column('filename', sa.String(length=512), nullable=True),
    sa.Column('source_uri', sa.String(length=1024), nullable=True),
    sa.Column('source_type', sa.String(length=64), nullable=True),
    sa.Column('source_id', sa.String(length=36), nullable=True),
    sa.Column('acknowledged', sa.Boolean(), nullable=False),
    sa.Column('acknowledged_at', sa.DateTime(timezone=True), nullable=True),
    sa.Column('acknowledged_by', sa.String(length=255), nullable=True),
    sa.Column('notes', sa.Text(), nullable=True),
    sa.Column('case_id', sa.String(length=36), nullable=True),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.ForeignKeyConstraint(['case_id'], ['cases.id'], ),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_alerts_acknowledged'), 'alerts', ['acknowledged'], unique=False)
    _create_index(op.f('ix_alerts_alert_type'), 'alerts', ['alert_type'], unique=False)
    _create_index(op.f('ix_alerts_case_id'), 'alerts', ['case_id'], unique=False)
    _create_index(op.f('ix_alerts_job_type'), 'alerts', ['job_type'], unique=False)
    _create_index(op.f('ix_alerts_monitoring_job_id'), 'alerts', ['monitoring_job_id'], unique=False)
    _create_index(op.f('ix_alerts_severity'), 'alerts', ['severity'], unique=False)
    _create_index(op.f('ix_alerts_source_id'), 'alerts', ['source_id'], unique=False)
    _create_index(op.f('ix_alerts_source_type'), 'alerts', ['source_type'], unique=False)
    _create_table('call_tags',
    sa.Column('recording_id', backend.models.base.GUID(), nullable=False),
    sa.Column('tag', sa.String(length=128), nullable=False),
    sa.Column('source', sa.String(length=32), nullable=False),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.ForeignKeyConstraint(['recording_id'], ['recordings.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_call_tags_recording_id'), 'call_tags', ['recording_id'], unique=False)
    _create_index(op.f('ix_call_tags_source'), 'call_tags', ['source'], unique=False)
    _create_index(op.f('ix_call_tags_tag'), 'call_tags', ['tag'], unique=False)
    _create_table('case_annotations',
    sa.Column('case_id', backend.models.base.GUID(), nullable=False),
    sa.Column('body', sa.Text(), nullable=False),
    sa.Column('created_by', sa.String(length=255), nullable=True),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.ForeignKeyConstraint(['case_id'], ['cases.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_case_annotations_case_id'), 'case_annotations', ['case_id'], unique=False)
    _create_table('case_recordings',
    sa.Column('case_id', backend.models.base.GUID(), nullable=False),
    sa.Column('recording_id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.ForeignKeyConstraint(['case_id'], ['cases.id'], ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['recording_id'], ['recordings.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('case_id', 'recording_id')
    )
    _create_table('conversion_jobs',
    sa.Column('recording_id', backend.models.base.GUID(), nullable=False),
    sa.Column('status', sa.String(length=32), nullable=False),
    sa.Column('error', sa.Text(), nullable=True),
    sa.Column('started_at', sa.DateTime(timezone=True), nullable=True),
    sa.Column('finished_at', sa.DateTime(timezone=True), nullable=True),
    sa.Column('output_uri', sa.String(length=1024), nullable=True),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.ForeignKeyConstraint(['recording_id'], ['recordings.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_conversion_jobs_recording_id'), 'conversion_jobs', ['recording_id'], unique=False)
    _create_table('llm_call_summaries',
    sa.Column('recording_id', backend.models.base.GUID(), nullable=False),
    sa.Column('provider', sa.String(length=64), nullable=False),
    sa.Column('model', sa.String(length=128), nullable=False),
    sa.Column('overall_risk', sa.String(length=32), nullable=True),
    sa.Column('summary', sa.Text(), nullable=True),
    sa.Column('raw', sa.Text(), nullable=True),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.ForeignKeyConstraint(['recording_id'], ['recordings.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_llm_call_summaries_recording_id'), 'llm_call_summaries', ['recording_id'], unique=False)
    _create_table('monitored_user_identifiers',
    sa.Column('monitored_user_id', backend.models.base.GUID(), nullable=False),
    sa.Column('technology_id', backend.models.base.GUID(), nullable=False),
    sa.Column('external_user_id', sa.String(length=255), nullable=False),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.ForeignKeyConstraint(['monitored_user_id'], ['monitored_users.id'], ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['technology_id'], ['technologies.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id'),
    sa.UniqueConstraint('technology_id', 'external_user_id', name='uq_monitored_user_identifier_tech_external')
    )
    _create_index(op.f('ix_monitored_user_identifiers_external_user_id'), 'monitored_user_identifiers', ['external_user_id'], unique=False)
    _create_index(op.f('ix_monitored_user_identifiers_monitored_user_id'), 'monitored_user_identifiers', ['monitored_user_id'], unique=False)
    _create_index(op.f('ix_monitored_user_identifiers_technology_id'), 'monitored_user_identifiers', ['technology_id'], unique=False)
    _create_table('organisations',
    sa.Column('site_id', backend.models.base.GUID(), nullable=False),
    sa.Column('name', sa.String(length=255), nullable=False),
    sa.Column('retention_days', sa.Integer(), nullable=True),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.ForeignKeyConstraint(['site_id'], ['sites.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_organisations_name'), 'organisations', ['name'], unique=False)
    _create_index(op.f('ix_organisations_site_id'), 'organisations', ['site_id'], unique=False)
    _create_table('folders',
    sa.Column('organisation_id', backend.models.base.GUID(), nullable=False),
    sa.Column('technology_id', backend.models.base.GUID(), nullable=True),
    sa.Column('technology_label', sa.String(length=255), nullable=True),
    sa.Column('name', sa.String(length=255), nullable=False),
    sa.Column('description', sa.Text(), nullable=True),
    sa.Column('retention_days', sa.Integer(), nullable=True),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.ForeignKeyConstraint(['organisation_id'], ['organisations.id'], ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['technology_id'], ['technologies.id'], ondelete='SET NULL'),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_folders_name'), 'folders', ['name'], unique=False)
    _create_index(op.f('ix_folders_organisation_id'), 'folders', ['organisation_id'], unique=False)
    _create_index(op.f('ix_folders_technology_id'), 'folders', ['technology_id'], unique=False)
    _create_table('transcription_jobs',
    sa.Column('recording_id', backend.models.base.GUID(), nullable=False),
    sa.Column('conversion_job_id', backend.models.base.GUID(), nullable=True),
    sa.Column('model_size', sa.String(length=32), nullable=False),
    sa.Column('language', sa.String(length=16), nullable=True),
    sa.Column('translate', sa.Boolean(), nullable=False),
    sa.Column('status', sa.String(length=32), nullable=False),
    sa.Column('error', sa.Text(), nullable=True),
    sa.Column('started_at', sa.DateTime(timezone=True), nullable=True),
    sa.Column('finished_at', sa.DateTime(timezone=True), nullable=True),
    sa.Column('transcript_uri', sa.String(length=1024), nullable=True),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.ForeignKeyConstraint(['conversion_job_id'], ['conversion_jobs.id'], ondelete='SET NULL'),
    sa.ForeignKeyConstraint(['recording_id'], ['recordings.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_transcription_jobs_recording_id'), 'transcription_jobs', ['recording_id'], unique=False)
    _create_table('qa_monitoring_jobs',
    sa.Column('name', sa.String(length=255), nullable=False),
    sa.Column('job_type', sa.String(length=32), nullable=False),
    sa.Column('folder_id', backend.models.base.GUID(), nullable=True),
    sa.Column('monitor_path', sa.String(length=1000), nullable=False),
    sa.Column('red_folder', sa.String(length=1000), nullable=False),
    sa.Column('amber_folder', sa.String(length=1000), nullable=False),
    sa.Column('green_folder', sa.String(length=1000), nullable=False),
    sa.Column('retention_days', sa.Integer(), nullable=False),
    sa.Column('active', sa.Boolean(), nullable=False),
    sa.Column('description', sa.String(length=1000), nullable=True),
    sa.Column('config', sa.JSON(), nullable=True),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.ForeignKeyConstraint(['folder_id'], ['folders.id'], ondelete='SET NULL'),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_qa_monitoring_jobs_folder_id'), 'qa_monitoring_jobs', ['folder_id'], unique=False)
    _create_table('transcripts',
    sa.Column('recording_id', backend.models.base.GUID(), nullable=False),
    sa.Column('transcription_job_id', backend.models.base.GUID(), nullable=True),
    sa.Column('text', sa.Text(), nullable=False),
    sa.Column('summary', sa.Text(), nullable=True),
    sa.Column('language', sa.String(length=16), nullable=True),
    sa.Column('word_count', sa.Integer(), nullable=True),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.ForeignKeyConstraint(['recording_id'], ['recordings.id'], ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['transcription_job_id'], ['transcription_jobs.id'], ondelete='SET NULL'),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_transcripts_recording_id'), 'transcripts', ['recording_id'], unique=False)
    _create_table('file_artifacts',
    sa.Column('recording_id', backend.models.base.GUID(), nullable=True),
    sa.Column('transcript_id', backend.models.base.GUID(), nullable=True),
    sa.Column('kind', sa.String(length=64), nullable=False),
    sa.Column('storage_uri', sa.String(length=1024), nullable=False),
    sa.Column('mime_type', sa.String(length=128), nullable=True),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.ForeignKeyConstraint(['recording_id'], ['recordings.id'], ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['transcript_id'], ['transcripts.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_file_artifacts_recording_id'), 'file_artifacts', ['recording_id'], unique=False)
    _create_index(op.f('ix_file_artifacts_transcript_id'), 'file_artifacts', ['transcript_id'], unique=False)
    _create_table('qa_processed_files',
    sa.Column('monitoring_job_id', backend.models.base.GUID(), nullable=False),
    sa.Column('source_path', sa.String(length=1500), nullable=False),
    sa.Column('file_size', sa.Integer(), nullable=False),
    sa.Column('mtime', sa.Integer(), nullable=False),
    sa.Column('rag_status', sa.String(length=16), nullable=False),
    sa.Column('priority', sa.String(length=16), nullable=False),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.ForeignKeyConstraint(['monitoring_job_id'], ['qa_monitoring_jobs.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_qa_processed_files_monitoring_job_id'), 'qa_processed_files', ['monitoring_job_id'], unique=False)
    _create_index(op.f('ix_qa_processed_files_priority'), 'qa_processed_files', ['priority'], unique=False)
    _create_index(op.f('ix_qa_processed_files_rag_status'), 'qa_processed_files', ['rag_status'], unique=False)
    _create_index(op.f('ix_qa_processed_files_source_path'), 'qa_processed_files', ['source_path'], unique=False)
    _create_table('qa_reports',
    sa.Column('monitoring_job_id', backend.models.base.GUID(), nullable=True),
    sa.Column('filename', sa.String(length=512), nullable=False),
    sa.Column('source_uri', sa.String(length=2048), nullable=True),
    sa.Column('assurance_pass', sa.Boolean(), nullable=False),
    sa.Column('rag_status', sa.String(length=16), nullable=False),
    sa.Column('priority', sa.String(length=16), nullable=False),
    sa.Column('fail_reasons', sa.JSON(), nullable=True),
    sa.Column('report', sa.JSON(), nullable=False),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.ForeignKeyConstraint(['monitoring_job_id'], ['qa_monitoring_jobs.id'], ondelete='SET NULL'),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_qa_reports_filename'), 'qa_reports', ['filename'], unique=False)
    _create_index(op.f('ix_qa_reports_monitoring_job_id'), 'qa_reports', ['monitoring_job_id'], unique=False)
    _create_index(op.f('ix_qa_reports_priority'), 'qa_reports', ['priority'], unique=False)
    _create_index(op.f('ix_qa_reports_rag_status'), 'qa_reports', ['rag_status'], unique=False)
    _create_table('transcript_segments',
    sa.Column('transcript_id', backend.models.base.GUID(), nullable=False),
    sa.Column('start', sa.Float(), nullable=False),
    sa.Column('end', sa.Float(), nullable=False),
    sa.Column('speaker_label', sa.Text(), nullable=True),
    sa.Column('text', sa.Text(), nullable=False),
    sa.Column('confidence', sa.Float(), nullable=True),
    sa.Column('words', sa.JSON(), nullable=True),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.ForeignKeyConstraint(['transcript_id'], ['transcripts.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_transcript_segments_transcript_id'), 'transcript_segments', ['transcript_id'], unique=False)
    _create_table('lexicon_hits',
    sa.Column('lexicon_id', backend.models.base.GUID(), nullable=False),
    sa.Column('recording_id', backend.models.base.GUID(), nullable=False),
    sa.Column('transcript_segment_id', backend.models.base.GUID(), nullable=True),
    sa.Column('matched_text', sa.Text(), nullable=False),
    sa.Column('excerpt', sa.Text(), nullable=True),
    sa.Column('start', sa.Float(), nullable=True),
    sa.Column('end', sa.Float(), nullable=True),
    sa.Column('confidence', sa.Float(), nullable=True),
    sa.Column('id', backend.models.base.GUID(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=False),
    sa.ForeignKeyConstraint(['lexicon_id'], ['lexicons.id'], ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['recording_id'], ['recordings.id'], ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['transcript_segment_id'], ['transcript_segments.id'], ondelete='SET NULL'),
    sa.PrimaryKeyConstraint('id')
    )
    _create_index(op.f('ix_lexicon_hits_lexicon_id'), 'lexicon_hits', ['lexicon_id'], unique=False)
    _create_index(op.f('ix_lexicon_hits_recording_id'), 'lexicon_hits', ['recording_id'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_lexicon_hits_recording_id'), table_name='lexicon_hits')
    op.drop_index(op.f('ix_lexicon_hits_lexicon_id'), table_name='lexicon_hits')
    op.drop_table('lexicon_hits')
    op.drop_index(op.f('ix_transcript_segments_transcript_id'), table_name='transcript_segments')
    op.drop_table('transcript_segments')
    op.drop_index(op.f('ix_qa_reports_rag_status'), table_name='qa_reports')
    op.drop_index(op.f('ix_qa_reports_priority'), table_name='qa_reports')
    op.drop_index(op.f('ix_qa_reports_monitoring_job_id'), table_name='qa_reports')
    op.drop_index(op.f('ix_qa_reports_filename'), table_name='qa_reports')
    op.drop_table('qa_reports')
    op.drop_index(op.f('ix_qa_processed_files_source_path'), table_name='qa_processed_files')
    op.drop_index(op.f('ix_qa_processed_files_rag_status'), table_name='qa_processed_files')
    op.drop_index(op.f('ix_qa_processed_files_priority'), table_name='qa_processed_files')
    op.drop_index(op.f('ix_qa_processed_files_monitoring_job_id'), table_name='qa_processed_files')
    op.drop_table('qa_processed_files')
    op.drop_index(op.f('ix_file_artifacts_transcript_id'), table_name='file_artifacts')
    op.drop_index(op.f('ix_file_artifacts_recording_id'), table_name='file_artifacts')
    op.drop_table('file_artifacts')
    op.drop_index(op.f('ix_transcripts_recording_id'), table_name='transcripts')
    op.drop_table('transcripts')
    op.drop_index(op.f('ix_qa_monitoring_jobs_folder_id'), table_name='qa_monitoring_jobs')
    op.drop_table('qa_monitoring_jobs')
    op.drop_index(op.f('ix_transcription_jobs_recording_id'), table_name='transcription_jobs')
    op.drop_table('transcription_jobs')
    op.drop_index(op.f('ix_folders_technology_id'), table_name='folders')
    op.drop_index(op.f('ix_folders_organisation_id'), table_name='folders')
    op.drop_index(op.f('ix_folders_name'), table_name='folders')
    op.drop_table('folders')
    op.drop_index(op.f('ix_organisations_site_id'), table_name='organisations')
    op.drop_index(op.f('ix_organisations_name'), table_name='organisations')
    op.drop_table('organisations')
    op.drop_index(op.f('ix_monitored_user_identifiers_technology_id'), table_name='monitored_user_identifiers')
    op.drop_index(op.f('ix_monitored_user_identifiers_monitored_user_id'), table_name='monitored_user_identifiers')
    op.drop_index(op.f('ix_monitored_user_identifiers_external_user_id'), table_name='monitored_user_identifiers')
    op.drop_table('monitored_user_identifiers')
    op.drop_index(op.f('ix_llm_call_summaries_recording_id'), table_name='llm_call_summaries')
    op.drop_table('llm_call_summaries')
    op.drop_index(op.f('ix_conversion_jobs_recording_id'), table_name='conversion_jobs')
    op.drop_table('conversion_jobs')
    op.drop_table('case_recordings')
    op.drop_index(op.f('ix_case_annotations_case_id'), table_name='case_annotations')
    op.drop_table('case_annotations')
    op.drop_index(op.f('ix_call_tags_tag'), table_name='call_tags')
    op.drop_index(op.f('ix_call_tags_source'), table_name='call_tags')
    op.drop_index(op.f('ix_call_tags_recording_id'), table_name='call_tags')
    op.drop_table('call_tags')
    op.drop_index(op.f('ix_alerts_source_type'), table_name='alerts')
    op.drop_index(op.f('ix_alerts_source_id'), table_name='alerts')
    op.drop_index(op.f('ix_alerts_severity'), table_name='alerts')
    op.drop_index(op.f('ix_alerts_monitoring_job_id'), table_name='alerts')
    op.drop_index(op.f('ix_alerts_job_type'), table_name='alerts')
    op.drop_index(op.f('ix_alerts_case_id'), table_name='alerts')
    op.drop_index(op.f('ix_alerts_alert_type'), table_name='alerts')
    op.drop_index(op.f('ix_alerts_acknowledged'), table_name='alerts')
    op.drop_table('alerts')
    op.drop_index(op.f('ix_technologies_name'), table_name='technologies')
    op.drop_table('technologies')
    op.drop_index(op.f('ix_sites_name'), table_name='sites')
    op.drop_table('sites')
    op.drop_index(op.f('ix_recordings_legal_hold'), table_name='recordings')
    op.drop_table('recordings')
    op.drop_index(op.f('ix_monitored_users_site_id'), table_name='monitored_users')
    op.drop_index(op.f('ix_monitored_users_organisation_id'), table_name='monitored_users')
    op.drop_index(op.f('ix_monitored_users_folder_id'), table_name='monitored_users')
    op.drop_index(op.f('ix_monitored_users_email'), table_name='monitored_users')
    op.drop_index(op.f('ix_monitored_users_company_user_id'), table_name='monitored_users')
    op.drop_index(op.f('ix_monitored_users_ad_user_principal_name'), table_name='monitored_users')
    op.drop_index(op.f('ix_monitored_users_ad_sam_account_name'), table_name='monitored_users')
    op.drop_table('monitored_users')
    op.drop_table('llm_review_contexts')
    op.drop_index(op.f('ix_lexicons_phrase'), table_name='lexicons')
    op.drop_table('lexicons')
    op.drop_index(op.f('ix_category_settings_category_name'), table_name='category_settings')
    op.drop_table('category_settings')
    op.drop_table('cases')
    op.drop_index(op.f('ix_capture_reviews_status'), table_name='capture_reviews')
    op.drop_index(op.f('ix_capture_reviews_capture_recording_id'), table_name='capture_reviews')
    op.drop_table('capture_reviews')
    op.drop_index(op.f('ix_audit_logs_status_code'), table_name='audit_logs')
    op.drop_index(op.f('ix_audit_logs_path'), table_name='audit_logs')
    op.drop_index(op.f('ix_audit_logs_method'), table_name='audit_logs')
    op.drop_table('audit_logs')
    op.drop_table('app_settings')
