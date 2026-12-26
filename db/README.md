# Base de datos SITH — baseline, migraciones y fixtures

Decisión de arquitectura: `SITH-UX-2.0/decisions/ADR-003-database-migrations.md`.

```
db/
  baseline/0000_baseline.sql   esquema completo, solo DDL (sin datos, propietarios ni privilegios)
  baseline/inventario.json     catálogo esperado tras reconstruir (tablas, columnas, restricciones,
                               índices, secuencias, funciones, triggers)
  migrations/NNNN_nombre.sql   cambios posteriores al baseline (inmutables una vez aplicados)
  fixtures/NNNN_nombre.sql     datos 100 % ficticios para pruebas
  migrar.js                    ejecutor de migraciones (registro + checksum + bloqueo consultivo)
  sql-analisis.js              analizador léxico y lista permitida de SQL (baseline y migraciones)
  inventario.js                extracción del catálogo (solo lee el catálogo del sistema)
  consultas/                   consultas de solo lectura para operación (no son migraciones)
  herramientas/                sanitizar-baseline.js, generar-inventario.js
```

## Reglas

- **El baseline no se edita.** Cualquier cambio estructural va en una migración nueva
  `db/migrations/NNNN_nombre.sql` (4 dígitos, minúsculas y `_`), con número mayor al último.
- Una migración aplicada **no se modifica**: el ejecutor compara SHA-256 y rechaza cambios.
- Cada ejecución corre en una sola transacción, serializada con `pg_advisory_xact_lock`:
  ejecuciones simultáneas se esperan y nunca aplican dos veces lo mismo; si algo falla,
  no queda nada aplicado.
- **SQL permitido** (`sql-analisis.js`, ADR-003 §2): solo DDL `CREATE`/`ALTER`/`DROP` de tipos de
  objeto listados, `COMMENT ON` y `SET` de parámetros de sesión listados. Se rechazan, antes de
  tocar la base: control de transacción (`BEGIN`, `COMMIT`, `END`, `ROLLBACK`, `SAVEPOINT`…),
  `DO`, `CALL`, DML, `GRANT`/`REVOKE`, `OWNER TO`, `SET ROLE`, `VACUUM`, `CONCURRENTLY` y
  `CREATE TABLE … AS`. Las palabras dentro de cadenas, comentarios o cuerpos `$$…$$` no cuentan.
  Además, cada sentencia se ejecuta dentro de `EXECUTE` (PostgreSQL impide ahí `COMMIT`) y se
  verifica que la transacción y el bloqueo siguen siendo los iniciales antes del `COMMIT`.
- Sin datos en el baseline ni en migraciones. Los catálogos institucionales no se versionan aquí.
- **Fase 02B:** el ejecutor solo opera sobre el PostgreSQL efímero de pruebas
  (`cluster_name` `sith-test-<id>`, conexión por socket). No se usa contra bases existentes:
  la adopción en desarrollo/producción requiere una fase y autorización propias.

## Pruebas

```
npm run test:aislado          # modo completo: copia aislada + PostgreSQL 18 efímero
                              # (Podman, sin red, tmpfs); exige 0 pruebas omitidas (si no, exit 3)
npm run test:aislado -- --sin-bd   # modo explícito sin BD: las pruebas de BD se omiten
```

Códigos de salida del ejecutor: 0 éxito · 1 fallos de la suite · 3 modo completo con pruebas
omitidas o sin resumen · 70 configuración insegura · 75 limpieza no verificada (contenedor
presente o de estado desconocido: la siguiente ejecución lo recupera) · 124 tiempo agotado ·
128+n señal.

Requisitos: Podman y la imagen `docker.io/library/postgres:18` ya descargada
(el ejecutor usa `--pull=never`). Con `npm test` simple (sin ejecutor) las pruebas de BD
se omiten con motivo explícito.

## Regenerar el baseline (solo con autorización)

1. Exportación estructural autorizada de la instancia fuente:
   `pg_dump --schema-only --no-owner --no-privileges -f esquema.sql`
   (fuera del repositorio; quien tenga la credencial la ejecuta).
2. `node db/herramientas/sanitizar-baseline.js esquema.sql db/baseline/0000_baseline.sql "<fuente>"`
   — analiza el volcado léxicamente y aborta si hay sentencias fuera de la lista permitida
   (datos, propietarios, privilegios…), comentarios que no sean de pg_dump o literales/cuerpos
   de función con indicios de datos sensibles (correos, hashes, claves, IP, cédulas…).
   Límite: inspección por patrones; revisar también el inventario de literales.
3. `node db/herramientas/generar-inventario.js` — reconstruye desde cero en un PostgreSQL
   efímero y escribe `inventario.json`. `--comprobar` verifica sin escribir.
4. Cambiar el baseline invalida bases ya migradas (checksum de la versión 0000):
   solo es válido mientras no exista ninguna adopción fuera del entorno de pruebas.
