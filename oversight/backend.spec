# -*- mode: python ; coding: utf-8 -*-


a = Analysis(
    ['backend\\desktop_launcher.py'],
    pathex=[],
    binaries=[],
    # The migration scripts, read at startup by backend/db/migrate.py.
    # They go under "migrations" so they do not sit in the alembic package's folder.
    datas=[('alembic\\env.py', 'migrations'), ('alembic\\versions\\*.py', 'migrations\\versions')],
    hiddenimports=['logging.config'],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name='backend',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
