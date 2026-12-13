@echo off
rem Thin wrapper so msb-ui setup can be run from cmd.exe too.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1" %*