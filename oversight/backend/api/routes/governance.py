from __future__ import annotations

from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from backend.dependencies import get_db
from backend.models.folder import Folder
from backend.models.organisation import Organisation
from backend.models.qa_monitoring_job import QAMonitoringJob
from backend.models.site import Site


router = APIRouter(prefix="/governance", tags=["governance"])


class SiteCreate(BaseModel):
    name: str = Field(..., min_length=1)
    retention_days: Optional[int] = None


class SiteUpdate(BaseModel):
    name: Optional[str] = Field(None, min_length=1)
    retention_days: Optional[int] = None


class SiteResponse(BaseModel):
    id: str
    name: str
    retention_days: Optional[int] = None
    created_at: str
    updated_at: str


class OrganisationCreate(BaseModel):
    site_id: str
    name: str = Field(..., min_length=1)
    retention_days: Optional[int] = None


class OrganisationUpdate(BaseModel):
    site_id: Optional[str] = None
    name: Optional[str] = Field(None, min_length=1)
    retention_days: Optional[int] = None


class OrganisationResponse(BaseModel):
    id: str
    site_id: str
    name: str
    retention_days: Optional[int] = None
    created_at: str
    updated_at: str


class FolderCreate(BaseModel):
    organisation_id: str
    name: str = Field(..., min_length=1)
    description: Optional[str] = None
    retention_days: Optional[int] = None
    technology_id: Optional[str] = None
    technology_label: Optional[str] = None


class FolderUpdate(BaseModel):
    organisation_id: Optional[str] = None
    name: Optional[str] = Field(None, min_length=1)
    description: Optional[str] = None
    retention_days: Optional[int] = None
    technology_id: Optional[str] = None
    technology_label: Optional[str] = None


class FolderResponse(BaseModel):
    id: str
    organisation_id: str
    name: str
    description: Optional[str] = None
    retention_days: Optional[int] = None
    technology_id: Optional[str] = None
    technology_label: Optional[str] = None
    created_at: str
    updated_at: str

    monitoring_total: int
    monitoring_active: int


class LinkJobRequest(BaseModel):
    job_id: str


class MonitoringJobResponse(BaseModel):
    id: str
    name: str
    job_type: str
    folder_id: Optional[str] = None
    active: bool
    monitor_path: str
    config: Optional[dict] = None


def _to_site_response(s: Site) -> SiteResponse:
    return SiteResponse(
        id=str(s.id),
        name=s.name,
        retention_days=getattr(s, "retention_days", None),
        created_at=s.created_at.isoformat() if s.created_at else "",
        updated_at=s.updated_at.isoformat() if s.updated_at else "",
    )


def _to_org_response(o: Organisation) -> OrganisationResponse:
    return OrganisationResponse(
        id=str(o.id),
        site_id=str(o.site_id),
        name=o.name,
        retention_days=getattr(o, "retention_days", None),
        created_at=o.created_at.isoformat() if o.created_at else "",
        updated_at=o.updated_at.isoformat() if o.updated_at else "",
    )


def _folder_counts(db: Session, folder_id: str) -> tuple[int, int]:
    total = int(
        db.execute(
            select(func.count(QAMonitoringJob.id)).where(QAMonitoringJob.folder_id == folder_id)
        ).scalar_one()
    )
    active = int(
        db.execute(
            select(func.count(QAMonitoringJob.id)).where(
                QAMonitoringJob.folder_id == folder_id, QAMonitoringJob.active == True  # noqa: E712
            )
        ).scalar_one()
    )
    return total, active


def _to_folder_response(db: Session, f: Folder) -> FolderResponse:
    total, active = _folder_counts(db, str(f.id))
    return FolderResponse(
        id=str(f.id),
        organisation_id=str(f.organisation_id),
        name=f.name,
        description=f.description,
        retention_days=getattr(f, "retention_days", None),
        technology_id=str(getattr(f, "technology_id", None)) if getattr(f, "technology_id", None) else None,
        technology_label=getattr(f, "technology_label", None),
        created_at=f.created_at.isoformat() if f.created_at else "",
        updated_at=f.updated_at.isoformat() if f.updated_at else "",
        monitoring_total=total,
        monitoring_active=active,
    )


@router.get("/sites", response_model=list[SiteResponse])
def list_sites(db: Session = Depends(get_db)):
    rows = db.execute(select(Site).order_by(Site.name.asc())).scalars().all()
    return [_to_site_response(s) for s in rows]


@router.post("/sites", response_model=SiteResponse, status_code=status.HTTP_201_CREATED)
def create_site(body: SiteCreate, db: Session = Depends(get_db)):
    name = body.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="name is required")

    exists = db.execute(select(Site).where(Site.name == name)).scalars().first()
    if exists is not None:
        raise HTTPException(status_code=400, detail="site name already exists")

    s = Site(name=name, retention_days=body.retention_days)
    db.add(s)
    db.commit()
    db.refresh(s)
    return _to_site_response(s)


@router.patch("/sites/{site_id}", response_model=SiteResponse)
def update_site(site_id: UUID, body: SiteUpdate, db: Session = Depends(get_db)):
    s = db.get(Site, site_id)
    if s is None:
        raise HTTPException(status_code=404, detail="Site not found")
    if body.name is not None:
        name = body.name.strip()
        if not name:
            raise HTTPException(status_code=400, detail="name is required")
        s.name = name
    if body.retention_days is not None:
        s.retention_days = int(body.retention_days)
    db.commit()
    db.refresh(s)
    return _to_site_response(s)


@router.delete("/sites/{site_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_site(site_id: UUID, db: Session = Depends(get_db)):
    s = db.get(Site, site_id)
    if s is None:
        raise HTTPException(status_code=404, detail="Site not found")
    db.delete(s)
    db.commit()
    return None


@router.get("/organisations", response_model=list[OrganisationResponse])
def list_organisations(site_id: Optional[str] = None, db: Session = Depends(get_db)):
    stmt = select(Organisation)
    if site_id:
        stmt = stmt.where(Organisation.site_id == site_id)
    stmt = stmt.order_by(Organisation.name.asc())
    rows = db.execute(stmt).scalars().all()
    return [_to_org_response(o) for o in rows]


@router.post("/organisations", response_model=OrganisationResponse, status_code=status.HTTP_201_CREATED)
def create_organisation(body: OrganisationCreate, db: Session = Depends(get_db)):
    site = db.get(Site, UUID(body.site_id)) if body.site_id else None
    if site is None:
        raise HTTPException(status_code=400, detail="Invalid site_id")
    o = Organisation(site_id=site.id, name=body.name.strip(), retention_days=body.retention_days)
    db.add(o)
    db.commit()
    db.refresh(o)
    return _to_org_response(o)


@router.patch("/organisations/{org_id}", response_model=OrganisationResponse)
def update_organisation(org_id: UUID, body: OrganisationUpdate, db: Session = Depends(get_db)):
    o = db.get(Organisation, org_id)
    if o is None:
        raise HTTPException(status_code=404, detail="Organisation not found")
    if body.site_id is not None:
        site = db.get(Site, UUID(body.site_id)) if body.site_id else None
        if site is None:
            raise HTTPException(status_code=400, detail="Invalid site_id")
        o.site_id = site.id
    if body.name is not None:
        o.name = body.name.strip()
    if body.retention_days is not None:
        o.retention_days = int(body.retention_days)
    db.commit()
    db.refresh(o)
    return _to_org_response(o)


@router.delete("/organisations/{org_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_organisation(org_id: UUID, db: Session = Depends(get_db)):
    o = db.get(Organisation, org_id)
    if o is None:
        raise HTTPException(status_code=404, detail="Organisation not found")
    db.delete(o)
    db.commit()
    return None


@router.get("/folders", response_model=list[FolderResponse])
def list_folders(organisation_id: Optional[str] = None, db: Session = Depends(get_db)):
    stmt = select(Folder)
    if organisation_id:
        stmt = stmt.where(Folder.organisation_id == organisation_id)
    stmt = stmt.order_by(Folder.name.asc())
    rows = db.execute(stmt).scalars().all()
    return [_to_folder_response(db, f) for f in rows]


@router.post("/folders", response_model=FolderResponse, status_code=status.HTTP_201_CREATED)
def create_folder(body: FolderCreate, db: Session = Depends(get_db)):
    org = db.get(Organisation, UUID(body.organisation_id)) if body.organisation_id else None
    if org is None:
        raise HTTPException(status_code=400, detail="Invalid organisation_id")
    f = Folder(
        organisation_id=org.id,
        name=body.name.strip(),
        description=(body.description or None),
        retention_days=body.retention_days,
        technology_id=body.technology_id,
        technology_label=(body.technology_label.strip() if body.technology_label else None),
    )
    db.add(f)
    db.commit()
    db.refresh(f)
    return _to_folder_response(db, f)


@router.get("/monitoring-jobs", response_model=list[MonitoringJobResponse])
def list_monitoring_jobs(folder_id: Optional[str] = None, unlinked_only: bool = False, db: Session = Depends(get_db)):
    stmt = select(QAMonitoringJob)
    if unlinked_only:
        stmt = stmt.where(QAMonitoringJob.folder_id.is_(None))
    if folder_id:
        stmt = stmt.where(QAMonitoringJob.folder_id == folder_id)
    stmt = stmt.order_by(QAMonitoringJob.created_at.desc())
    rows = db.execute(stmt).scalars().all()
    return [
        MonitoringJobResponse(
            id=str(j.id),
            name=j.name,
            job_type=j.job_type,
            folder_id=str(getattr(j, "folder_id", None)) if getattr(j, "folder_id", None) else None,
            active=bool(j.active),
            monitor_path=j.monitor_path,
            config=getattr(j, "config", None),
        )
        for j in rows
    ]


@router.patch("/folders/{folder_id}", response_model=FolderResponse)
def update_folder(folder_id: UUID, body: FolderUpdate, db: Session = Depends(get_db)):
    f = db.get(Folder, folder_id)
    if f is None:
        raise HTTPException(status_code=404, detail="Folder not found")
    if body.organisation_id is not None:
        org = db.get(Organisation, UUID(body.organisation_id)) if body.organisation_id else None
        if org is None:
            raise HTTPException(status_code=400, detail="Invalid organisation_id")
        f.organisation_id = org.id
    if body.name is not None:
        f.name = body.name.strip()
    if body.description is not None:
        f.description = body.description
    if body.retention_days is not None:
        f.retention_days = int(body.retention_days)
    if body.technology_id is not None:
        f.technology_id = body.technology_id or None
    if body.technology_label is not None:
        f.technology_label = body.technology_label.strip() if body.technology_label else None
    db.commit()
    db.refresh(f)
    return _to_folder_response(db, f)


@router.delete("/folders/{folder_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_folder(folder_id: UUID, db: Session = Depends(get_db)):
    f = db.get(Folder, folder_id)
    if f is None:
        raise HTTPException(status_code=404, detail="Folder not found")
    db.delete(f)
    db.commit()
    return None


@router.get("/folders/{folder_id}/jobs", response_model=list[dict])
def list_folder_jobs(folder_id: UUID, db: Session = Depends(get_db)):
    rows = db.execute(select(QAMonitoringJob).where(QAMonitoringJob.folder_id == str(folder_id))).scalars().all()
    return [
        {
            "id": str(j.id),
            "name": j.name,
            "job_type": j.job_type,
            "active": bool(j.active),
            "monitor_path": j.monitor_path,
            "config": getattr(j, "config", None),
        }
        for j in rows
    ]


@router.post("/folders/{folder_id}/link-job", status_code=status.HTTP_200_OK)
def link_job(folder_id: UUID, body: LinkJobRequest, db: Session = Depends(get_db)):
    f = db.get(Folder, folder_id)
    if f is None:
        raise HTTPException(status_code=404, detail="Folder not found")

    try:
        job_uuid = UUID(body.job_id)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid job_id")

    job = db.get(QAMonitoringJob, job_uuid)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")

    job.folder_id = str(f.id)
    db.commit()
    return {"ok": True}


@router.post("/folders/{folder_id}/unlink-job", status_code=status.HTTP_200_OK)
def unlink_job(folder_id: UUID, body: LinkJobRequest, db: Session = Depends(get_db)):
    f = db.get(Folder, folder_id)
    if f is None:
        raise HTTPException(status_code=404, detail="Folder not found")

    try:
        job_uuid = UUID(body.job_id)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid job_id")

    job = db.get(QAMonitoringJob, job_uuid)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")

    if str(job.folder_id or "") != str(f.id):
        raise HTTPException(status_code=400, detail="Job is not linked to this folder")

    job.folder_id = None
    db.commit()
    return {"ok": True}
