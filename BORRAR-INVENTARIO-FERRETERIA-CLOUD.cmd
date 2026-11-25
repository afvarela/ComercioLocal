@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\delete-hardware-inventory-cloud.ps1" -Confirmar
if errorlevel 1 (
  echo.
  echo No se borro el inventario de Ferreteria. Revisa el mensaje mostrado arriba.
  pause
  exit /b 1
)
echo.
echo Productos e inventario de Ferreteria eliminados correctamente.
pause
