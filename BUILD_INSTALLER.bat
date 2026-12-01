@echo off
title PrintHub - Build Desktop App Installer
echo ====================================================
echo Building PrintHub Desktop Windows Installer (.exe)...
echo ====================================================
cd /d "%~dp0printhub-electron"
call npm run build:win
if %ERRORLEVEL% NEQ 0 (
    echo [ERROR] Build failed! Check terminal output above.
    pause
    exit /b %ERRORLEVEL%
)

echo [OK] Copying installer to root \installer folder...
node -e "const fs = require('fs'); const path = require('path'); const pkg = require('./package.json'); const exe = 'Printhub Setup ' + pkg.version + '.exe'; const src = path.join('dist', exe); const dest = path.join('..', 'installer', exe); fs.copyFileSync(src, dest); console.log('[SUCCESS] Installer copied to installer/' + exe);"
pause
