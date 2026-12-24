@echo off
cd /d D:\repos\foundry-wanderersguide-import
echo ===== %DATE% %TIME% =====>> db\reports\wg-keyword-snapshot-refresh.log
"C:\Program Files\nodejs\node.exe" db\tools\refresh-wg-keyword-snapshot.mjs --target vps --source production --apply-if-changed >> db\reports\wg-keyword-snapshot-refresh.log 2>&1
if errorlevel 1 exit /b 1
"C:\Program Files\nodejs\node.exe" db\tools\refresh-wg-keyword-snapshot.mjs --target local --source production --apply-if-changed >> db\reports\wg-keyword-snapshot-refresh.log 2>&1
if errorlevel 1 exit /b 1
"C:\Program Files\nodejs\node.exe" -e "const r=require('./db/reports/wg-keyword-snapshot-refresh-local.json'); process.exit(r.apply ? 0 : 2)"
if errorlevel 1 if not errorlevel 2 exit /b 1
if errorlevel 2 exit /b 0
cd /d D:\repos\WanderersGuideUI
"C:\Program Files\nodejs\node.exe" scripts\export-foundry-reverse-lookup.mjs >> D:\repos\foundry-wanderersguide-import\db\reports\wg-keyword-snapshot-refresh.log 2>&1
if errorlevel 1 exit /b 1
cd /d D:\repos\foundry-wanderersguide-import
"C:\Program Files\nodejs\node.exe" db\tools\export-match-catalog.mjs >> db\reports\wg-keyword-snapshot-refresh.log 2>&1

