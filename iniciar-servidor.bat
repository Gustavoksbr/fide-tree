@echo off
title FIDE Tree
cd /d "%~dp0"
echo Iniciando o FIDE Tree em http://localhost:8787 ...
start "" http://localhost:8787
node proxy\server.mjs
pause
