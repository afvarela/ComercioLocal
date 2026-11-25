$ErrorActionPreference = 'Stop'
$Project = Split-Path -Parent $PSScriptRoot
Set-Location $Project
$Excel = Join-Path $Project 'importaciones\INVENTARIO FERRETERIA.xlsx'
$Sql = Join-Path $Project 'tmp\import-hardware-d1.sql'
$Node = 'C:\Users\User\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
if (-not (Test-Path $Node)) { $Node = (Get-Command node -ErrorAction Stop).Source }
$Wrangler = Join-Path $Project 'node_modules\wrangler\wrangler-dist\cli.js'
if (-not (Test-Path $Wrangler)) { throw 'Wrangler no esta instalado. Ejecute npm install.' }
if (-not (Test-Path -LiteralPath $Excel)) { throw "No se encontro el archivo. Copielo en: $Excel" }

$Python = $null
$PythonArgs = @()
$ProjectPython = Join-Path $Project '.venv\Scripts\python.exe'
$Bundled = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe'
if (Test-Path $ProjectPython) { $Python = $ProjectPython }
elseif (Test-Path $Bundled) { $Python = $Bundled }
elseif (Get-Command python -ErrorAction SilentlyContinue) { $Python = (Get-Command python).Source }
elseif (Get-Command py -ErrorAction SilentlyContinue) { $Python = (Get-Command py).Source; $PythonArgs = @('-3') }
if (-not $Python) { throw 'Instale Python 3.11 o superior.' }
& $Python @PythonArgs -c "import importlib.util,sys; sys.exit(0 if importlib.util.find_spec('openpyxl') else 1)"
if ($LASTEXITCODE -ne 0) {
    Write-Host 'Instalando la dependencia para leer Excel...'
    if (-not (Test-Path $ProjectPython)) {
        & $Python @PythonArgs -m venv (Join-Path $Project '.venv')
        if ($LASTEXITCODE -ne 0) { throw 'No se pudo crear el entorno Python del proyecto.' }
        $Python = $ProjectPython
        $PythonArgs = @()
    }
    & $Python @PythonArgs -m pip install -r (Join-Path $Project 'requirements.txt')
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo instalar openpyxl.' }
}

Write-Host 'Se agregaran o actualizaran articulos solamente en FERRETERIA.' -ForegroundColor Yellow
Write-Host 'La existencia indicada se registra como inventario inicial. El supermercado no se modifica.'
Write-Host 'Una fila identica ya importada no duplica la existencia.'
$Answer = Read-Host 'Escriba IMPORTAR para continuar'
if ($Answer -cne 'IMPORTAR') { throw 'Operacion cancelada.' }

Write-Host '1/3 Validando Excel y generando SQL...'
& $Python @PythonArgs (Join-Path $Project 'scripts\import_hardware_inventory.py') --target sql --file $Excel --output $Sql --confirm IMPORTAR
if ($LASTEXITCODE -ne 0) { throw 'No se pudo validar el archivo Excel.' }

Write-Host '2/3 Importando maestro e inventario en Cloudflare D1...'
& $Node $Wrangler d1 execute comercio-local --remote --file $Sql --config cloudflare/wrangler.jsonc
if ($LASTEXITCODE -ne 0) { throw 'D1 no pudo completar la importacion.' }

Write-Host '3/3 Verificando Ferreteria...'
$Query = "SELECT (SELECT COUNT(*) FROM products WHERE business_id=2 AND active=1) products, (SELECT COUNT(*) FROM lots WHERE business_id=2 AND code LIKE 'FERR-IMPORT-%') imported_lots, (SELECT COUNT(*) FROM stock_moves WHERE business_id=2 AND request_id LIKE 'import-ferreteria:%') movements"
$Raw = & $Node $Wrangler d1 execute comercio-local --remote --command $Query --json --config cloudflare/wrangler.jsonc
if ($LASTEXITCODE -ne 0) { throw 'La carga termino, pero no se pudo verificar D1.' }
$Result = $Raw | ConvertFrom-Json
$Products = [int]$Result[0].results[0].products
$Lots = [int]$Result[0].results[0].imported_lots
$Movements = [int]$Result[0].results[0].movements
if ($Lots -ne $Movements) { throw "Verificacion inesperada: lotes=$Lots, movimientos=$Movements" }
Write-Host "Importacion completada: $Products articulos activos en Ferreteria y $Lots entradas importadas." -ForegroundColor Green
