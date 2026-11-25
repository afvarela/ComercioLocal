param([switch]$Confirmar)
$ErrorActionPreference = 'Stop'
$Project = Split-Path -Parent $PSScriptRoot
Set-Location $Project
$Node = 'C:\Users\User\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
if (-not (Test-Path $Node)) { $Node = (Get-Command node -ErrorAction Stop).Source }
$Wrangler = Join-Path $Project 'node_modules\wrangler\wrangler-dist\cli.js'
$Sql = Join-Path $Project 'cloudflare\delete-hardware-inventory.sql'
if (-not (Test-Path $Wrangler)) { throw 'Wrangler no esta instalado. Ejecute npm install.' }
if (-not (Test-Path $Sql)) { throw "No se encontro el SQL: $Sql" }
if (-not $Confirmar) { throw 'Falta la confirmacion interna del archivo CMD.' }

Write-Host 'ATENCION: se eliminaran todos los productos y existencias de FERRETERIA.' -ForegroundColor Red
Write-Host 'El mini market no se modificara. No se borraran ventas ni recibos.'
$Answer = Read-Host 'Escriba BORRAR FERRETERIA para continuar'
if ($Answer -cne 'BORRAR FERRETERIA') { throw 'Operacion cancelada.' }

Write-Host '1/3 Verificando que los productos no tengan ventas, compras, devoluciones o despachos...'
$CheckQuery = @"
SELECT
 (SELECT COUNT(*) FROM sale_lines WHERE product_id IN (SELECT id FROM products WHERE business_id=2)) sale_lines,
 (SELECT COUNT(*) FROM dispatch_lines WHERE product_id IN (SELECT id FROM products WHERE business_id=2)) dispatch_lines,
 (SELECT COUNT(*) FROM sales_return_lines WHERE product_id IN (SELECT id FROM products WHERE business_id=2)) sales_return_lines,
 (SELECT COUNT(*) FROM purchase_lines WHERE product_id IN (SELECT id FROM products WHERE business_id=2)) purchase_lines,
 (SELECT COUNT(*) FROM purchase_return_lines WHERE product_id IN (SELECT id FROM products WHERE business_id=2)) purchase_return_lines
"@
$Raw = & $Node $Wrangler d1 execute comercio-local --remote --command $CheckQuery --json --config cloudflare/wrangler.jsonc
if ($LASTEXITCODE -ne 0) { throw 'No se pudo verificar D1. No se borro nada.' }
$Result = $Raw | ConvertFrom-Json
$Usage = $Result[0].results[0]
$Related = [int]$Usage.sale_lines + [int]$Usage.dispatch_lines + [int]$Usage.sales_return_lines + [int]$Usage.purchase_lines + [int]$Usage.purchase_return_lines
if ($Related -gt 0) {
    throw "No se puede borrar: existen documentos relacionados (ventas=$($Usage.sale_lines), despachos=$($Usage.dispatch_lines), devoluciones de venta=$($Usage.sales_return_lines), compras=$($Usage.purchase_lines), devoluciones de compra=$($Usage.purchase_return_lines)). No se borro nada."
}

Write-Host '2/3 Eliminando exclusivamente productos e inventario de business_id=2...'
& $Node $Wrangler d1 execute comercio-local --remote --file $Sql --config cloudflare/wrangler.jsonc
if ($LASTEXITCODE -ne 0) { throw 'D1 no pudo completar el borrado.' }

Write-Host '3/3 Verificando el resultado...'
$VerifyQuery = "SELECT (SELECT COUNT(*) FROM products WHERE business_id=2) products, (SELECT COUNT(*) FROM lots WHERE business_id=2) lots, (SELECT COUNT(*) FROM stock_moves WHERE business_id=2) movements, (SELECT COUNT(*) FROM products WHERE business_id=1) minimarket"
$VerifyRaw = & $Node $Wrangler d1 execute comercio-local --remote --command $VerifyQuery --json --config cloudflare/wrangler.jsonc
if ($LASTEXITCODE -ne 0) { throw 'El borrado termino, pero no se pudo verificar D1.' }
$VerifyResult = $VerifyRaw | ConvertFrom-Json
$State = $VerifyResult[0].results[0]
if ([int]$State.products -ne 0 -or [int]$State.lots -ne 0 -or [int]$State.movements -ne 0) {
    throw "Verificacion inesperada: productos=$($State.products), lotes=$($State.lots), movimientos=$($State.movements)"
}
Write-Host "Ferreteria limpia. El mini market conserva $($State.minimarket) productos." -ForegroundColor Green
Write-Host 'Cierre y vuelva a abrir la aplicacion para refrescar el catalogo local.'
