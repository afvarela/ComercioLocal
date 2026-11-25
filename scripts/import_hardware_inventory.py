"""Importa el maestro y el inventario inicial de la ferreteria desde Excel."""
from __future__ import annotations

import argparse
import hashlib
import re
import sqlite3
import sys
import unicodedata
from contextlib import closing
from dataclasses import dataclass, replace
from datetime import datetime
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from pathlib import Path

try:
    from openpyxl import load_workbook
except ImportError as error:
    raise SystemExit(
        "Falta openpyxl. Ejecute: py -3 -m pip install -r requirements.txt"
    ) from error

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_FILE = ROOT / "importaciones" / "INVENTARIO FERRETERIA.xlsx"
DEFAULT_DATABASE = ROOT / "data" / "comercio.sqlite3"
BUSINESS_ID = 2
SKU_PREFIX = "FERR-"
LOT_PREFIX = "FERR-IMPORT-"
CATEGORY = "Importacion Excel Ferreteria"
IMPORT_REFERENCE = "Carga inicial Excel Ferreteria"
EXPECTED_HEADERS = (
    "nombre del producto",
    "um",
    "precio de venta",
    "costo",
    "inventario",
)


@dataclass(frozen=True)
class ProductRow:
    excel_row: int
    source_rows: tuple[int, ...]
    sku: str
    name: str
    source_unit: str
    unit: str
    price_basis: int
    price: int
    cost: int
    qty: int
    lot_code: str


def clean(value: object) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()


def normalized(value: object) -> str:
    text = unicodedata.normalize("NFD", clean(value).casefold())
    return re.sub(r"[^a-z0-9]+", " ", "".join(
        character for character in text if unicodedata.category(character) != "Mn"
    )).strip()


def number(value: object, field: str, row: int) -> Decimal:
    if value is None or clean(value) == "":
        return Decimal(0)
    raw = clean(value).replace("$", "").replace(" ", "")
    if "," in raw and "." in raw:
        raw = raw.replace(".", "").replace(",", ".")
    elif "," in raw:
        pieces = raw.split(",")
        raw = "".join(pieces) if len(pieces[-1]) == 3 else ".".join(pieces)
    elif "." in raw:
        pieces = raw.split(".")
        if len(pieces) > 1 and len(pieces[-1]) == 3 and all(piece.isdigit() for piece in pieces):
            raw = "".join(pieces)
    try:
        result = Decimal(raw)
    except (InvalidOperation, ValueError) as error:
        raise ValueError(f"Fila {row}: {field} no es numerico: {value!r}") from error
    if not result.is_finite() or result < 0:
        raise ValueError(f"Fila {row}: {field} debe ser mayor o igual a cero")
    return result


def money(value: object, field: str, row: int) -> int:
    return int((number(value, field, row) * 100).quantize(
        Decimal("1"), rounding=ROUND_HALF_UP
    ))


def unit_and_qty(unit_value: object, qty_value: object, row: int) -> tuple[str, int, int]:
    source = normalized(unit_value) or "und"
    qty = number(qty_value, "inventario", row)
    if source in {"m", "mt", "mts", "metro", "metros"}:
        return "m", 1000, int((qty * 1000).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    if source in {"kg", "kilo", "kilos", "kilogramo", "kilogramos"}:
        return "g", 1000, int((qty * 1000).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    if source in {"lb", "libra", "libras"}:
        return "g", 500, int((qty * 500).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    if source in {"g", "gr", "gramo", "gramos"}:
        return "g", 1000, int(qty.quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    if qty != qty.to_integral_value(rounding=ROUND_HALF_UP):
        raise ValueError(f"Fila {row}: el inventario por unidad debe ser un numero entero")
    return "und", 1, int(qty)


def stable_sku(name: str, unit: str) -> str:
    digest = hashlib.sha256(f"{normalized(name)}|{unit}".encode("utf-8")).hexdigest()[:12]
    return SKU_PREFIX + digest.upper()


def stable_lot_code(name: str, unit: str, qty: int, cost: int) -> str:
    digest = hashlib.sha256(
        f"{normalized(name)}|{unit}|{qty}|{cost}".encode("utf-8")
    ).hexdigest()[:16]
    return LOT_PREFIX + digest.upper()


def load_products(path: Path, sheet_name: str = "Productos") -> list[ProductRow]:
    if not path.exists():
        raise FileNotFoundError(f"No existe el archivo: {path}")
    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        sheet = workbook[sheet_name] if sheet_name in workbook.sheetnames else workbook.active
        rows = sheet.iter_rows(min_col=1, max_col=5, values_only=True)
        try:
            headers = tuple(normalized(value) for value in next(rows))
        except StopIteration as error:
            raise ValueError("El archivo Excel esta vacio") from error
        if headers != EXPECTED_HEADERS:
            raise ValueError(
                "Las primeras cinco columnas deben ser: Nombre del Producto, UM, "
                f"Precio de venta, Costo e inventario. Se encontraron: {headers}"
            )
        products: list[ProductRow] = []
        positions: dict[tuple[str, str], int] = {}
        for row, values in enumerate(rows, start=2):
            name = clean(values[0])
            if not name:
                continue
            source_unit = clean(values[1]) or "UND"
            unit, basis, qty = unit_and_qty(source_unit, values[4], row)
            key = (normalized(name), unit)
            price = money(values[2], "precio de venta", row)
            cost = money(values[3], "costo", row)
            if key in positions:
                position = positions[key]
                previous = products[position]
                merged_price = price if price > 0 else previous.price
                merged_cost = cost if cost > 0 else previous.cost
                merged_qty = previous.qty + qty
                products[position] = replace(
                    previous,
                    source_rows=previous.source_rows + (row,),
                    price=merged_price,
                    cost=merged_cost,
                    qty=merged_qty,
                    lot_code=stable_lot_code(name, unit, merged_qty, merged_cost),
                )
                continue
            positions[key] = len(products)
            products.append(ProductRow(
                row, (row,), stable_sku(name, unit), name[:200], source_unit, unit, basis,
                price, cost, qty, stable_lot_code(name, unit, qty, cost),
            ))
    finally:
        workbook.close()
    if not products:
        raise ValueError("No se encontraron productos para importar")
    return products


def sql_value(value: object) -> str:
    return "NULL" if value is None else "'" + str(value).replace("'", "''") + "'"


def product_selector(item: ProductRow, alias: str = "products") -> str:
    return (
        f"{alias}.business_id={BUSINESS_ID} AND "
        f"({alias}.sku={sql_value(item.sku)} OR "
        f"TRIM({alias}.name)={sql_value(item.name)} COLLATE NOCASE)"
    )


def sql_statements(products: list[ProductRow]) -> str:
    created = datetime.now().astimezone().isoformat(timespec="seconds")
    lines = [
        "-- Carga aditiva de maestro e inventario inicial de Ferreteria.",
        "-- No elimina productos, ventas, lotes ni movimientos existentes.",
    ]
    for item in products:
        rows_text = ", ".join(str(row) for row in item.source_rows)
        description = (
            f"Importado desde Excel, filas {rows_text}. UM original: {item.source_unit}"
        )
        selector = product_selector(item)
        lines.append(
            "UPDATE products SET "
            f"name={sql_value(item.name)},price={item.price},active=1,"
            f"current_cost=CASE WHEN NOT EXISTS(SELECT 1 FROM lots current_lots WHERE current_lots.business_id={BUSINESS_ID} AND current_lots.product_id=products.id AND current_lots.qty>0) THEN {item.cost} ELSE current_cost END,"
            f"description=CASE WHEN TRIM(description)='' THEN {sql_value(description)} ELSE description END,"
            f"category=CASE WHEN TRIM(category)='' THEN {sql_value(CATEGORY)} ELSE category END "
            f"WHERE {selector};"
        )
        lines.append(
            "INSERT INTO products(business_id,sku,barcode,name,description,category,unit,price,price_basis,image,min_stock,perishable,active,current_cost,max_stock,reorder_point,lead_time_days) "
            f"SELECT {BUSINESS_ID},{sql_value(item.sku)},NULL,{sql_value(item.name)},{sql_value(description)},{sql_value(CATEGORY)},{sql_value(item.unit)},{item.price},{item.price_basis},'',0,0,1,{item.cost},0,0,3 "
            f"WHERE NOT EXISTS(SELECT 1 FROM products WHERE {selector});"
        )
        if item.qty <= 0:
            continue
        lines.append(
            "INSERT INTO lots(business_id,product_id,code,expires,qty,cost,cost_basis,supplier,reference,created,original_qty,purchase_id,status) "
            f"SELECT {BUSINESS_ID},p.id,{sql_value(item.lot_code)},NULL,{item.qty},{item.cost},{item.price_basis},'Inventario inicial',{sql_value(IMPORT_REFERENCE)},{sql_value(created)},{item.qty},NULL,'Activo' "
            f"FROM products p WHERE {product_selector(item, 'p')} AND NOT EXISTS(SELECT 1 FROM lots old WHERE old.business_id={BUSINESS_ID} AND old.product_id=p.id AND old.code={sql_value(item.lot_code)}) "
            "ORDER BY CASE WHEN p.sku=" + sql_value(item.sku) + " THEN 0 ELSE 1 END,p.id LIMIT 1;"
        )
        lines.append(
            "INSERT INTO stock_moves(business_id,product_id,lot_id,user_id,created,qty,kind,reference,cost,cost_basis,balance_before,balance_after,note,request_id) "
            f"SELECT {BUSINESS_ID},p.id,l.id,(SELECT id FROM users WHERE active=1 ORDER BY CASE WHEN role='admin' THEN 0 ELSE 1 END,id LIMIT 1),{sql_value(created)},{item.qty},'Inventario inicial',{sql_value(item.lot_code)},{item.cost},{item.price_basis},"
            f"(SELECT COALESCE(SUM(qty),0)-l.qty FROM lots WHERE business_id={BUSINESS_ID} AND product_id=p.id),"
            f"(SELECT COALESCE(SUM(qty),0) FROM lots WHERE business_id={BUSINESS_ID} AND product_id=p.id),{sql_value(IMPORT_REFERENCE)},{sql_value('import-ferreteria:'+item.lot_code)} "
            f"FROM products p JOIN lots l ON l.product_id=p.id AND l.business_id={BUSINESS_ID} AND l.code={sql_value(item.lot_code)} "
            f"WHERE {product_selector(item, 'p')} AND NOT EXISTS(SELECT 1 FROM stock_moves WHERE business_id={BUSINESS_ID} AND request_id={sql_value('import-ferreteria:'+item.lot_code)}) "
            "ORDER BY CASE WHEN p.sku=" + sql_value(item.sku) + " THEN 0 ELSE 1 END,p.id LIMIT 1;"
        )
        lines.append(
            "UPDATE products SET current_cost=COALESCE((SELECT CAST(ROUND("
            "SUM(l.qty*l.cost*1.0/CASE WHEN products.unit='g' THEN l.cost_basis WHEN products.unit='m' THEN 1000 ELSE 1 END)*"
            "CASE WHEN products.unit='g' THEN products.price_basis WHEN products.unit='m' THEN 1000 ELSE 1 END/SUM(l.qty)) AS INTEGER) "
            f"FROM lots l WHERE l.product_id=products.id AND l.business_id={BUSINESS_ID} AND l.qty>0),{item.cost}) "
            f"WHERE {product_selector(item)};"
        )
    lines += [
        f"SELECT COUNT(*) productos_ferreteria FROM products WHERE business_id={BUSINESS_ID} AND active=1;",
        f"SELECT COUNT(*) lotes_importados FROM lots WHERE business_id={BUSINESS_ID} AND code LIKE '{LOT_PREFIX}%';",
    ]
    return "\n".join(lines) + "\n"


def import_local(products: list[ProductRow], database: Path) -> tuple[Path, int, int]:
    sys.path.insert(0, str(ROOT))
    from server import Store

    store = Store(database)
    backup_dir = database.parent / "backups"
    backup_dir.mkdir(parents=True, exist_ok=True)
    backup = backup_dir / f"antes-ferreteria-{datetime.now():%Y%m%d-%H%M%S}.sqlite3"
    with closing(sqlite3.connect(database)) as source, closing(sqlite3.connect(backup)) as target:
        source.backup(target)
    created = datetime.now().astimezone().isoformat(timespec="seconds")
    added_lots = 0
    db = store.connect()
    with db:
        user = db.execute(
            "SELECT id FROM users WHERE active=1 ORDER BY CASE WHEN role='admin' THEN 0 ELSE 1 END,id LIMIT 1"
        ).fetchone()
        if not user:
            raise RuntimeError("Primero abra la aplicacion y cree el usuario administrador.")
        existing = db.execute(
            "SELECT id,sku,name,unit FROM products WHERE business_id=? ORDER BY id",
            (BUSINESS_ID,),
        ).fetchall()
        by_name = {(normalized(row["name"]), row["unit"]): row for row in existing}
        by_sku = {row["sku"]: row for row in existing}
        for item in products:
            row = by_sku.get(item.sku) or by_name.get((normalized(item.name), item.unit))
            rows_text = ", ".join(str(row) for row in item.source_rows)
            description = f"Importado desde Excel, filas {rows_text}. UM original: {item.source_unit}"
            if row:
                product_id = row["id"]
                db.execute(
                    "UPDATE products SET name=?,price=?,active=1,current_cost=CASE WHEN NOT EXISTS(SELECT 1 FROM lots WHERE business_id=? AND product_id=products.id AND qty>0) THEN ? ELSE current_cost END,description=CASE WHEN TRIM(description)='' THEN ? ELSE description END,category=CASE WHEN TRIM(category)='' THEN ? ELSE category END WHERE id=? AND business_id=?",
                    (item.name,item.price,BUSINESS_ID,item.cost,description,CATEGORY,product_id,BUSINESS_ID),
                )
            else:
                product_id = db.execute(
                    "INSERT INTO products(business_id,sku,barcode,name,description,category,unit,price,price_basis,image,min_stock,perishable,active,current_cost,max_stock,reorder_point,lead_time_days) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (BUSINESS_ID,item.sku,None,item.name,description,CATEGORY,item.unit,item.price,item.price_basis,"",0,0,1,item.cost,0,0,3),
                ).lastrowid
                new_row={"id":product_id,"sku":item.sku,"name":item.name,"unit":item.unit}
                by_sku[item.sku]=new_row;by_name[(normalized(item.name),item.unit)]=new_row
            if item.qty <= 0 or db.execute(
                "SELECT 1 FROM lots WHERE business_id=? AND product_id=? AND code=?",
                (BUSINESS_ID,product_id,item.lot_code),
            ).fetchone():
                continue
            before = db.execute(
                "SELECT COALESCE(SUM(qty),0) FROM lots WHERE business_id=? AND product_id=?",
                (BUSINESS_ID,product_id),
            ).fetchone()[0]
            lot_id = db.execute(
                "INSERT INTO lots(business_id,product_id,code,expires,qty,cost,cost_basis,supplier,reference,created,original_qty,purchase_id,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (BUSINESS_ID,product_id,item.lot_code,None,item.qty,item.cost,item.price_basis,"Inventario inicial",IMPORT_REFERENCE,created,item.qty,None,"Activo"),
            ).lastrowid
            db.execute(
                "INSERT INTO stock_moves(business_id,product_id,lot_id,user_id,created,qty,kind,reference,cost,cost_basis,balance_before,balance_after,note,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (BUSINESS_ID,product_id,lot_id,user["id"],created,item.qty,"Inventario inicial",item.lot_code,item.cost,item.price_basis,before,before+item.qty,IMPORT_REFERENCE,"import-ferreteria:"+item.lot_code),
            )
            product = db.execute("SELECT * FROM products WHERE id=?",(product_id,)).fetchone()
            store.update_average(db,product)
            added_lots += 1
    return backup, len(products), added_lots


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Importa el maestro y el inventario inicial de la Ferreteria"
    )
    parser.add_argument("--file", type=Path, default=DEFAULT_FILE)
    parser.add_argument("--sheet", default="Productos")
    parser.add_argument("--target", choices=("local", "sql", "validate"), default="validate")
    parser.add_argument("--database", type=Path, default=DEFAULT_DATABASE)
    parser.add_argument("--output", type=Path, default=ROOT / "tmp" / "import-hardware-d1.sql")
    parser.add_argument("--confirm", default="")
    args = parser.parse_args()
    products = load_products(args.file.resolve(), args.sheet)
    print(
        f"Archivo validado: {len(products)} productos; "
        f"{sum(item.qty > 0 for item in products)} con existencia; "
        f"{sum(item.price == 0 for item in products)} con precio cero; "
        f"{sum(item.cost == 0 for item in products)} con costo cero."
    )
    if args.target == "validate":
        return
    if args.confirm != "IMPORTAR":
        raise SystemExit("Operacion cancelada. Use --confirm IMPORTAR.")
    if args.target == "sql":
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(sql_statements(products), encoding="utf-8", newline="\n")
        print(f"SQL generado: {args.output.resolve()}")
        return
    backup, count, lots = import_local(products, args.database.resolve())
    print(f"Importacion local completada: {count} articulos procesados y {lots} entradas de inventario nuevas.")
    print(f"Respaldo local anterior: {backup}")


if __name__ == "__main__":
    main()
