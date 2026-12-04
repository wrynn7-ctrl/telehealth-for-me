@echo off
rem Starts the telehealth server. Keep this window open while you see clients.
setlocal
title Telehealth server
cd /d "%~dp0"

echo Telehealth server
echo -----------------

where node >nul 2>nul
if errorlevel 1 goto :nonode

if exist node_modules\ws if exist node_modules\selfsigned if exist node_modules\qrcode-generator if exist node_modules\node-turn goto :installed
echo Installing, one time only. This can take a minute...
call npm install --omit=dev
if errorlevel 1 goto :failed
:installed

if exist data\config.json goto :configured
call npm run setup
if errorlevel 1 goto :failed
:configured

rem ---- Start Caddy (HTTPS) in its own minimized window, if it is set up ----
if "%TELEHEALTH_LAN%"=="1" goto :caddydone
set "CADDY="
if exist "%~dp0caddy.exe" set "CADDY=%~dp0caddy.exe"
if not defined CADDY for /f "delims=" %%i in ('where caddy 2^>nul') do if not defined CADDY set "CADDY=%%i"
if not defined CADDY goto :nocaddy
findstr /c:"visits.example.com" "%~dp0Caddyfile" >nul 2>nul
if not errorlevel 1 goto :caddyexample
tasklist /fi "imagename eq caddy.exe" 2>nul | find /i "caddy.exe" >nul
if not errorlevel 1 goto :caddyrunning
start "Telehealth HTTPS - Caddy" /min "%CADDY%" run --config "%~dp0Caddyfile"
echo HTTPS: Caddy started in a second, minimized window. Keep that open too.
goto :caddydone
:caddyrunning
echo HTTPS: Caddy is already running.
goto :caddydone
:caddyexample
echo HTTPS: not started. Put your domain in the Caddyfile first - see the README.
goto :caddydone
:nocaddy
echo HTTPS: not started. caddy.exe was not found in this folder - see the README.
:caddydone

rem ---- Which page to open in the browser (see "startupUrl" in the README) ----
set "STARTURL=http://localhost:3000/provider"
for /f "usebackq delims=" %%u in (`node server\startup-url.js`) do set "STARTURL=%%u"

echo.
echo Starting. Your provider page will open in your browser in a few seconds:
echo     %STARTURL%
echo.
echo Keep this window open while you see clients. Close it to stop the server.
echo.
start "" /min cmd /c "ping -n 4 127.0.0.1 >nul & explorer %STARTURL%"
node server\server.js

echo.
echo The server has stopped. If there is an error above, that is the reason.
pause
exit /b

:nonode
echo.
echo Node.js is not installed, or this window was opened before it was installed.
echo Install the LTS version from https://nodejs.org and run this file again.
pause
exit /b 1

:failed
echo.
echo Setup did not finish. The message above says why.
pause
exit /b 1
