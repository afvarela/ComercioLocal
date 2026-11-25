@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\import-hardware-inventory-cloud.ps1"
if errorlevel 1 (
  echo.
  echo La importacion de Ferreteria en Cloudflare no termino. Revisa el error mostrado arriba.
  pause
  exit /b 1
)
echo.
echo Importacion de Ferreteria en Cloudflare completada.
pause
