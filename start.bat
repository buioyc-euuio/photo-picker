@echo off
title Photo Picker
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. The download page will open now: install the LTS version, then run start.bat again. & start "" https://nodejs.org & pause & exit /b 1)
echo Keep this window open while you use Photo Picker. Close it to quit.
node server.js --open
pause
