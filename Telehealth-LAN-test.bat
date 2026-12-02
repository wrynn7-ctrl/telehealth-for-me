@echo off
rem Starts the server with local network testing switched on, so your own
rem devices on the same network can reach it. See the README.
set TELEHEALTH_LAN=1
call "%~dp0Telehealth.bat"
