// 01B.3 (F-01/F-01.1/F-02) — Publicación recuperable de archivos junto con
// PostgreSQL: carga VERSIONADA de certificados, firma de recepción y anexos.
// Regresión LEGÍTIMA sobre la aplicación real, el PostgreSQL efímero y un
// UPLOADS_DIR temporal, con material 100 % ficticio (certificados autofirmados
// generados aquí con node-forge; PDF generado con pdf-lib).
//
// Fallos inyectados SOLO en el entorno efímero:
//   - «antes del COMMIT»: trigger BEFORE que lanza una excepción (ROLLBACK);
//   - «durante el COMMIT, abortado»: trigger de restricción DIFERIDO que lanza
//     la excepción en el propio COMMIT (PostgreSQL revierte; la aplicación no
//     puede distinguirlo de un resultado incierto);
//   - «COMMIT confirmado y respuesta perdida»: el cliente del pool de la
//     aplicación ejecuta el COMMIT real y después informa un error de conexión;
//   - «error de conexión»: `pool.connect()` rechaza una vez;
//   - «reinicio»: restos de una subida interrumpida en el directorio;
//   - «ventanas de concurrencia»: triggers de sentencia que esperan un cerrojo
//     consultivo de la prueba, y una pausa de la firma justo después de leer
//     la referencia del certificado (envoltura de `pool.query` de la prueba).
import "../../support/aislamiento.js";

import { describe, test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sinPg, conectar } from "../../support/bd.js";
import { peticion } from "../../support/http.js";
import { iniciarEscenario, ID, ACCION } from "../../support/escenario-auth.js";

const uid = (s) => `00000000-0000-4000-8000-${s.padStart(12, "0")}`;
const P12_CLAVE = "clave-ficticia-f01";
const BASE_REL = "fixtures-f01/base-ficticia.pdf";
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const CN_ANTERIOR = "CERTIFICADO ANTERIOR FICTICIO F011";
const CN_NUEVO = "CERTIFICADO NUEVO FICTICIO F011";

describe("01B.3 — F-01/F-01.1/F-02: certificados versionados y publicación recuperable de documentos", () => {
  let e;
  let pool;
  let conectarOriginal;
  let consultarOriginal;
  let UP;
  let p12; // certificado ficticio «anterior» (CN_ANTERIOR)
  let p12Nuevo; // certificado ficticio «nuevo» (CN_NUEVO), misma contraseña
  let perderRespuestaCommit = false;
  let fallarConexion = false;
  let pausaReferencia = null; // { leida, continuar }: pausa a la firma tras leer p12_path
  let recepciones = 0;
  const TITULAR = () => ID.asistente2;
  const CERT_DIR = () => path.join(UP, "certificados");
  const fijo = (id = TITULAR().id) => path.join(CERT_DIR(), `${id}.p12`); // nombre anterior a 01B.3
  const ANTERIOR = () => Buffer.concat([p12, Buffer.from("|certificado-anterior-ficticio")]);
  const NUEVO = (n = "nuevo") => Buffer.concat([p12, Buffer.from(`|certificado-${n}-ficticio`)]);
  const VERSION = (id) => new RegExp(`^${id}\\.v-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}\\.p12$`);

  function certificadoFicticio(forge, cn, serie) {
    const claves = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = claves.publicKey;
    cert.serialNumber = serie;
    cert.validity.notBefore = new Date(Date.now() - 60_000);
    cert.validity.notAfter = new Date(Date.now() + 24 * 3600 * 1000);
    const attrs = [{ name: "commonName", value: cn }, { name: "organizationName", value: "ENTORNO DE PRUEBAS" }];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.sign(claves.privateKey, forge.md.sha256.create());
    return Buffer.from(
      forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(claves.privateKey, [cert], P12_CLAVE, { algorithm: "3des" })).getBytes(),
      "binary",
    );
  }

  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    ({ pool } = await import("../../../src/db.js")); // el mismo pool que la aplicación
    UP = process.env.UPLOADS_DIR;
    assert.ok(UP && fs.existsSync(UP), "UPLOADS_DIR aislado");

    conectarOriginal = pool.connect.bind(pool);
    pool.connect = async function (...args) {
      if (typeof args[0] === "function") return conectarOriginal(...args); // pool.query interno
      if (fallarConexion) {
        fallarConexion = false;
        throw Object.assign(new Error("conexión rechazada (simulada)"), { code: "ECONNREFUSED" });
      }
      const c = await conectarOriginal();
      if (!c.__queryOriginal) {
        const original = c.query;
        c.__queryOriginal = original;
        c.query = function (q, ...r) {
          if (perderRespuestaCommit && q === "COMMIT") {
            return original.call(this, q, ...r).then(() => {
              throw Object.assign(new Error("respuesta del COMMIT perdida (simulada)"), { code: "08006" });
            });
          }
          return original.call(this, q, ...r);
        };
      }
      return c;
    };
    // Pausa opcional de la firma de recepción justo después de leer la
    // referencia confirmada del certificado (y antes de leer el archivo).
    consultarOriginal = pool.query;
    pool.query = function (q, ...r) {
      const p = consultarOriginal.call(this, q, ...r);
      const texto = typeof q === "string" ? q : q?.text;
      if (pausaReferencia && typeof texto === "string" && texto.includes("p12_path, p12_activo, nombres FROM core.servidor WHERE id = $1")) {
        const pausa = pausaReferencia;
        pausaReferencia = null;
        return p.then(async (res) => {
          pausa.leida();
          await pausa.continuar;
          return res;
        });
      }
      return p;
    };

    const { default: forge } = await import("node-forge");
    p12 = certificadoFicticio(forge, CN_ANTERIOR, "0f01");
    p12Nuevo = certificadoFicticio(forge, CN_NUEVO, "0f02");
    fs.mkdirSync(CERT_DIR(), { recursive: true });
    fs.writeFileSync(fijo(ID.servidor3.servidorId), p12);
    await e.sql(`UPDATE core.servidor SET p12_path = $2, p12_activo = true WHERE id = $1`,
      [ID.servidor3.servidorId, `/uploads/certificados/${ID.servidor3.servidorId}.p12`]);

    const { PDFDocument } = await import("@cantoo/pdf-lib");
    const doc = await PDFDocument.create();
    for (let i = 0; i < 2; i++) doc.addPage([612, 1008]).drawText(`DOCUMENTO BASE FICTICIO F01 - PAGINA ${i + 1}`, { x: 50, y: 950, size: 10 });
    fs.mkdirSync(path.join(UP, path.dirname(BASE_REL)), { recursive: true });
    fs.writeFileSync(path.join(UP, BASE_REL), Buffer.from(await doc.save()));

    await e.sql(`CREATE FUNCTION core.zz_fallo_prueba() RETURNS trigger LANGUAGE plpgsql AS $$
                 BEGIN RAISE EXCEPTION 'fallo inyectado por la prueba'; END $$`);
  });

  after(async () => {
    if (pool && conectarOriginal) pool.connect = conectarOriginal;
    if (pool && consultarOriginal) pool.query = consultarOriginal;
    if (e) await e.sql(`DROP FUNCTION IF EXISTS core.zz_fallo_prueba() CASCADE`).catch(() => {});
    await e?.cerrar();
  });

  afterEach(async () => {
    perderRespuestaCommit = false;
    fallarConexion = false;
    pausaReferencia = null;
    if (sinPg) return;
    for (const t of await e.sql(`SELECT tgname, tgrelid::regclass::text AS tabla FROM pg_trigger WHERE tgname LIKE 'zz_fallo%'`).then((r) => r.rows)) {
      await e.sql(`DROP TRIGGER ${t.tgname} ON ${t.tabla}`);
    }
  });

  const uno = async (sql, p) => (await e.sql(sql, p)).rows[0];
  const leer = (f) => (fs.existsSync(f) ? sha(fs.readFileSync(f)) : null);
  const listar = (dir, filtro = () => true) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter(filtro).sort() : []);
  const enDisco = (p12Path) => path.join(UP, p12Path.replace(/^\/uploads\//, ""));

  function multipart(token, ruta, nombre, tipo, contenido) {
    const limite = `----sithf01${crypto.randomUUID()}`;
    const cuerpo = Buffer.concat([
      Buffer.from(`--${limite}\r\nContent-Disposition: form-data; name="file"; filename="${nombre}"\r\nContent-Type: ${tipo}\r\n\r\n`),
      contenido,
      Buffer.from(`\r\n--${limite}--\r\n`),
    ]);
    return peticion(e.port, {
      method: "POST",
      path: ruta,
      headers: { authorization: `Bearer ${token}`, "content-type": `multipart/form-data; boundary=${limite}`, "content-length": cuerpo.length },
      body: cuerpo,
    });
  }

  /** Espera a que haya `n` sesiones de PostgreSQL esperando un cerrojo. */
  async function esperarCerrojos(monitor, n, salvo) {
    let resuelta = false;
    salvo?.then(() => (resuelta = true), () => (resuelta = true));
    for (let i = 0; i < 4000; i++) {
      const { rows } = await monitor.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
      );
      if (rows[0].n >= n || resuelta) return;
      await new Promise((r) => setTimeout(r, 2));
    }
    throw new Error("las peticiones no llegaron a esperar");
  }

  // ── F-01 / F-01.1: certificado versionado ──────────────────────────
  const propios = (id = TITULAR().id) => listar(CERT_DIR(), (f) => f.startsWith(`${id}.`));
  const versiones = (id = TITULAR().id) => propios(id).filter((f) => VERSION(id).test(f));
  const temporales = (id = TITULAR().id) => propios(id).filter((f) => f.includes(".subida-"));
  const estadoBd = () => uno(`SELECT p12_path, p12_activo FROM core.firmante WHERE id = $1`, [TITULAR().id]);
  const FIJO_BD = () => `/uploads/certificados/${TITULAR().id}.p12`;

  /** Titular con un certificado anterior registrado con el nombre fijo previo a 01B.3 (o sin ninguno). */
  async function prepararCertificado({ conAnterior = true } = {}) {
    for (const f of propios()) fs.unlinkSync(path.join(CERT_DIR(), f));
    if (conAnterior) {
      fs.writeFileSync(fijo(), ANTERIOR());
      await e.sql(`UPDATE core.firmante SET p12_path = $2, p12_activo = true WHERE id = $1`, [TITULAR().id, FIJO_BD()]);
    } else {
      await e.sql(`UPDATE core.firmante SET p12_path = NULL, p12_activo = false WHERE id = $1`, [TITULAR().id]);
    }
  }
  const subir = async (contenido, token) =>
    multipart(token ?? (await e.sesion(TITULAR())), "/api/firmas/subir-p12", "certificado-ficticio.p12", "application/x-pkcs12", contenido);
  const inyectarAntes = () =>
    e.sql(`CREATE TRIGGER zz_fallo_antes BEFORE UPDATE ON core.firmante FOR EACH ROW
           WHEN (NEW.id = '${TITULAR().id}' AND NEW.p12_activo) EXECUTE FUNCTION core.zz_fallo_prueba()`);
  const inyectarEnCommit = () =>
    e.sql(`CREATE CONSTRAINT TRIGGER zz_fallo_commit AFTER UPDATE ON core.firmante DEFERRABLE INITIALLY DEFERRED
           FOR EACH ROW WHEN (NEW.id = '${TITULAR().id}' AND NEW.p12_activo) EXECUTE FUNCTION core.zz_fallo_prueba()`);

  test("F-01 control (migración desde el nombre fijo): carga confirmada → versión nueva referenciada; la anterior, sin referencia, se retira; sin temporales", { skip: sinPg }, async () => {
    await prepararCertificado();
    const r = await subir(NUEVO());
    assert.equal(r.status, 200, r.texto);
    const [v] = versiones();
    assert.ok(v, propios().join(","));
    assert.equal(r.json.p12_path, `/uploads/certificados/${v}`, "p12_path referencia la versión (mismo directorio y extensión)");
    assert.deepEqual(await estadoBd(), { p12_path: r.json.p12_path, p12_activo: true });
    assert.equal(leer(enDisco(r.json.p12_path)), sha(NUEVO()));
    assert.deepEqual(propios(), [v], "solo queda la versión vigente");
  });

  test("F-01 cargas sucesivas: cada una crea un nombre nuevo, nunca escribe sobre la versión vigente", { skip: sinPg }, async () => {
    await prepararCertificado();
    const r1 = await subir(NUEVO("uno"));
    const huella1 = leer(enDisco(r1.json.p12_path));
    const r2 = await subir(NUEVO("dos"));
    assert.equal(r2.status, 200, r2.texto);
    assert.notEqual(r2.json.p12_path, r1.json.p12_path);
    assert.equal(huella1, sha(NUEVO("uno")), "la versión 1 nunca se modificó mientras fue vigente");
    assert.equal(fs.existsSync(enDisco(r1.json.p12_path)), false, "v1 sustituida y sin referencia: retirada");
    assert.deepEqual(propios(), [path.basename(r2.json.p12_path)]);
  });

  test("N-15 un archivo que no es PKCS#12, o de más de 1 MB → rechazado en JSON; el vigente intacto y sin temporales", { skip: sinPg }, async () => {
    await prepararCertificado();
    const bd0 = await estadoBd();
    for (const [contenido, status] of [
      [Buffer.from("no es un certificado"), 400],
      [Buffer.from("%PDF-1.4\n"), 400],
      [Buffer.from([0x30, 0x03, 0x02, 0x01, 0x03]), 400], // versión 3 sin contenido
      [Buffer.concat([p12, Buffer.alloc(1024 * 1024)]), 413],
    ]) {
      const r = await subir(contenido);
      assert.equal(r.status, status, r.texto);
      assert.ok(r.json?.message, "respuesta JSON");
      assert.deepEqual(await estadoBd(), bd0);
      assert.deepEqual(propios(), [`${TITULAR().id}.p12`]);
    }
  });

  test("F-01 versión de certificado por HTTP → 404 (SEC-01 se mantiene para el nombre nuevo)", { skip: sinPg }, async () => {
    await prepararCertificado();
    const r = await subir(NUEVO());
    assert.equal(r.status, 200, r.texto);
    for (const quien of [TITULAR(), ID.admin]) {
      const g = await e.pedir("GET", r.json.p12_path, { token: await e.sesion(quien) });
      assert.equal(g.status, 404, `${r.json.p12_path}: ${g.status}`);
    }
  });

  test("F-01 fallo antes del COMMIT → 500; el vigente NUNCA se tocó; BD sin cambios; la versión nueva se descarta", { skip: sinPg }, async () => {
    await prepararCertificado();
    const bd0 = await estadoBd();
    await inyectarAntes();
    const r = await subir(NUEVO());
    assert.equal(r.status, 500, r.texto);
    assert.deepEqual(await estadoBd(), bd0);
    assert.equal(leer(fijo()), sha(ANTERIOR()), "vigente intacto");
    assert.deepEqual(propios(), [`${TITULAR().id}.p12`], "sin versiones ni temporales");
  });

  test("F-01 primera carga con fallo antes del COMMIT → sin referencia ni archivos", { skip: sinPg }, async () => {
    await prepararCertificado({ conAnterior: false });
    await inyectarAntes();
    const r = await subir(NUEVO());
    assert.equal(r.status, 500, r.texto);
    assert.deepEqual(await estadoBd(), { p12_path: null, p12_activo: false });
    assert.deepEqual(propios(), []);
  });

  test("F-01 COMMIT abortado → 500 RESULTADO_INCIERTO; nada se borra; la BD sigue referenciando el vigente, que existe; la versión nueva queda HUÉRFANA y la siguiente carga la concilia", { skip: sinPg }, async () => {
    await prepararCertificado();
    const bd0 = await estadoBd();
    await inyectarEnCommit();
    const r = await subir(NUEVO());
    assert.equal(r.status, 500, r.texto);
    assert.equal(r.json.codigo, "RESULTADO_INCIERTO");
    assert.deepEqual(await estadoBd(), bd0, "PostgreSQL revirtió");
    assert.equal(leer(enDisco(bd0.p12_path)), sha(ANTERIOR()), "la referencia confirmada apunta a un archivo intacto");
    const [huerfana] = versiones();
    assert.equal(leer(path.join(CERT_DIR(), huerfana)), sha(NUEVO()), "versión no confirmada conservada (no se borra con resultado incierto)");
    await e.sql(`DROP TRIGGER zz_fallo_commit ON core.firmante`);
    const r2 = await subir(NUEVO("conciliacion"));
    assert.equal(r2.status, 200, r2.texto);
    assert.deepEqual(propios(), [path.basename(r2.json.p12_path)], "huérfana y anterior retiradas tras la confirmación");
  });

  test("F-01 COMMIT confirmado con respuesta perdida → 500 RESULTADO_INCIERTO; la BD referencia la versión nueva, que existe; el anterior se conserva hasta la siguiente carga", { skip: sinPg }, async () => {
    await prepararCertificado();
    perderRespuestaCommit = true;
    const r = await subir(NUEVO());
    perderRespuestaCommit = false;
    assert.equal(r.status, 500, r.texto);
    assert.equal(r.json.codigo, "RESULTADO_INCIERTO");
    const bd = await estadoBd();
    const [v] = versiones();
    assert.deepEqual(bd, { p12_path: `/uploads/certificados/${v}`, p12_activo: true }, "confirmado: referencia inequívoca a la versión");
    assert.equal(leer(enDisco(bd.p12_path)), sha(NUEVO()));
    assert.equal(leer(fijo()), sha(ANTERIOR()), "anterior conservado (resultado incierto)");
    const r2 = await subir(NUEVO("otro")); // la aplicación sigue operativa y concilia
    assert.equal(r2.status, 200, r2.texto);
    assert.deepEqual(propios(), [path.basename(r2.json.p12_path)]);
  });

  test("F-01 error de conexión con la BD → 500, sin temporal; certificado y BD intactos", { skip: sinPg }, async () => {
    await prepararCertificado();
    const bd0 = await estadoBd();
    fallarConexion = true;
    const r = await subir(NUEVO());
    assert.equal(r.status, 500, r.texto);
    assert.deepEqual(await estadoBd(), bd0);
    assert.deepEqual(propios(), [`${TITULAR().id}.p12`]);
  });

  test("F-01 reinicio: la siguiente carga retira temporales abandonados (>1 h) y versiones sin referencia; conserva el temporal reciente y el material referenciado por OTRA fila", { skip: sinPg }, async () => {
    await prepararCertificado();
    const viejo = path.join(CERT_DIR(), `${TITULAR().id}.subida-${crypto.randomUUID()}.p12`);
    const reciente = path.join(CERT_DIR(), `${TITULAR().id}.subida-${crypto.randomUUID()}.p12`);
    const huerfana = path.join(CERT_DIR(), `${TITULAR().id}.v-${crypto.randomUUID()}.p12`);
    const compartida = path.join(CERT_DIR(), `${TITULAR().id}.v-${crypto.randomUUID()}.p12`);
    for (const f of [viejo, reciente, huerfana, compartida]) fs.writeFileSync(f, "RESTO FICTICIO");
    const hace2h = new Date(Date.now() - 2 * 3600 * 1000);
    fs.utimesSync(viejo, hace2h, hace2h);
    // Datos heredados o manipulados: otras filas referencian el nombre fijo
    // del titular (su versión vigente hasta ahora) y una versión no vigente.
    // Ningún archivo se retira mientras alguna fila lo referencie.
    const otras = [ID.servidor3.servidorId, ID.servidor1.servidorId];
    const servidores0 = (await e.sql(`SELECT id, p12_path FROM core.servidor WHERE id = ANY($1::uuid[])`, [otras])).rows;
    await e.sql(`UPDATE core.servidor SET p12_path = $2 WHERE id = $1`, [otras[0], FIJO_BD()]);
    await e.sql(`UPDATE core.servidor SET p12_path = $2 WHERE id = $1`, [otras[1], `/uploads/certificados/${path.basename(compartida)}`]);
    try {
      const r = await subir(NUEVO());
      assert.equal(r.status, 200, r.texto);
      assert.equal(fs.existsSync(viejo), false, "temporal abandonado retirado (nunca referenciado)");
      assert.equal(fs.existsSync(reciente), true, "posible carga en curso: no se toca");
      assert.equal(fs.existsSync(huerfana), false, "versión sin referencia retirada bajo el bloqueo de la cuenta");
      assert.equal(leer(fijo()), sha(ANTERIOR()), "anterior referenciado por otra fila: se conserva tras la sustitución");
      assert.equal(fs.existsSync(compartida), true, "versión no vigente referenciada por otra fila: el barrido la conserva");
      for (const f of [reciente, compartida]) fs.unlinkSync(f);
    } finally {
      for (const s0 of servidores0) await e.sql(`UPDATE core.servidor SET p12_path = $2 WHERE id = $1`, [s0.id, s0.p12_path]);
    }
  });

  test("F-01 dos cargas simultáneas de la misma cuenta → se serializan: ambas 200; la BD referencia una versión existente y completa; no quedan otras", { skip: sinPg }, async () => {
    await prepararCertificado();
    const [a, b] = [NUEVO("a"), NUEVO("b")];
    const [ra, rb] = await Promise.all([subir(a), subir(b)]);
    assert.equal(ra.status, 200, ra.texto);
    assert.equal(rb.status, 200, rb.texto);
    const bd = await estadoBd();
    assert.ok([ra.json.p12_path, rb.json.p12_path].includes(bd.p12_path));
    assert.equal(leer(enDisco(bd.p12_path)), sha(bd.p12_path === ra.json.p12_path ? a : b));
    assert.deepEqual(propios(), [path.basename(bd.p12_path)]);
  });

  for (const falla of [true, false]) {
    test(`F-01 dos cargas solapadas de la misma cuenta, la primera retenida con su versión creada y después ${falla ? "fallida" : "confirmada"} → la segunda espera a la cuenta; la BD termina referenciando una versión EXISTENTE (sin barrer versiones en curso)`, { skip: sinPg }, async () => {
      // A crea su versión y queda retenida al empezar su UPDATE (trigger
      // BEFORE de sentencia, que no bloquea filas, esperando un cerrojo
      // consultivo de la prueba); B se lanza mientras tanto. Con el bloqueo de
      // la cuenta B espera; sin él, B barrería la versión de A (aún sin
      // referencia) y, si A confirma después, la BD referenciaría un archivo
      // inexistente.
      await prepararCertificado();
      const [tA, tB] = [await e.sesion(TITULAR()), await e.sesion(TITULAR())];
      const retencion = await conectar(e.bd.nombre);
      const monitor = await conectar(e.bd.nombre);
      try {
        await e.sql(`CREATE SEQUENCE core.zz_fallo_turno`);
        await e.sql(`CREATE FUNCTION core.zz_fallo_primero() RETURNS trigger LANGUAGE plpgsql AS $$
                     BEGIN
                       IF nextval('core.zz_fallo_turno') = 1 THEN
                         PERFORM pg_advisory_xact_lock(4201);
                         ${falla ? "RAISE EXCEPTION 'fallo inyectado por la prueba (primera subida)';" : ""}
                       END IF;
                       RETURN NULL;
                     END $$`);
        await e.sql(`CREATE TRIGGER zz_fallo_primero BEFORE UPDATE OF p12_activo ON core.firmante
                     FOR EACH STATEMENT EXECUTE FUNCTION core.zz_fallo_primero()`);
        await retencion.query(`SELECT pg_advisory_lock(4201)`);
        const [a, b] = [NUEVO("a"), NUEVO("b")];
        const pa = subir(a, tA);
        await esperarCerrojos(monitor, 1); // A retenida dentro de su UPDATE
        const pb = subir(b, tB);
        await esperarCerrojos(monitor, 2, pb); // B esperando a la cuenta (o, sin bloqueo, terminada)
        await retencion.query(`SELECT pg_advisory_unlock(4201)`);
        const [ra, rb] = await Promise.all([pa, pb]);
        assert.equal(ra.status, falla ? 500 : 200, ra.texto);
        assert.equal(rb.status, 200, rb.texto);
        const bd = await estadoBd();
        assert.ok(fs.existsSync(enDisco(bd.p12_path)), `la referencia confirmada existe (${bd.p12_path})`);
        assert.equal(bd.p12_path, rb.json.p12_path, "serializadas: B, posterior, queda vigente");
        assert.equal(leer(enDisco(bd.p12_path)), sha(b));
        assert.deepEqual(propios(), [path.basename(bd.p12_path)]);
      } finally {
        await retencion.end().catch(() => {});
        await monitor.end().catch(() => {});
        await e.sql(`DROP FUNCTION IF EXISTS core.zz_fallo_primero() CASCADE`).catch(() => {});
        await e.sql(`DROP SEQUENCE IF EXISTS core.zz_fallo_turno`).catch(() => {});
      }
    });
  }

  // ── F-02: firma de recepción ───────────────────────────────────────
  async function nuevaRecepcion() {
    recepciones++;
    const id = uid(`ac4${String(recepciones).padStart(2, "0")}`);
    const codigo = `FICT-F02-REC-${recepciones}`;
    await e.sql(
      `INSERT INTO core.accion_personal (id, tipo_accion_id, servidor_id, puesto_id, motivo, estado, archivo_aprueba_autoridad, codigo_elaboracion)
       VALUES ($1, $2, $3, $4, 'MOTIVO FICTICIO', 'APROBADO', $5, $6)`,
      [id, uid("b001"), ID.servidor3.servidorId, uid("e0004"), `/uploads/${BASE_REL}`, codigo],
    );
    await e.sql(`INSERT INTO core.accion_firma (accion_id, rol_firma, orden, servidor_id, estado) VALUES ($1, 'RECIBIDO', 6, $2, 'PENDIENTE')`,
      [id, ID.servidor3.servidorId]);
    // El código definitivo lo puede asignar la BD: el directorio sale de la fila.
    const real = (await uno(`SELECT codigo_elaboracion FROM core.accion_personal WHERE id = $1`, [id])).codigo_elaboracion || codigo;
    const dir = path.join(UP, "acciones", real, "firmas", "recibido");
    return { id, dir };
  }
  const estadoRecepcion = async (id) => ({
    archivo: (await uno(`SELECT archivo_recibido FROM core.accion_personal WHERE id = $1`, [id])).archivo_recibido,
    firma: (await uno(`SELECT estado FROM core.accion_firma WHERE accion_id = $1 AND rol_firma = 'RECIBIDO'`, [id])).estado,
  });
  const firmarRecepcion = async (id, token) =>
    e.pedir("POST", `/api/firmas/acciones/${id}/firmar-recepcion`, { token: token ?? (await e.sesion(ID.servidor3)), body: { password: P12_CLAVE } });
  const referenciaExiste = (archivo) => fs.existsSync(path.join(UP, archivo.replace(/^\/uploads\//, "")));

  test("F-02 recepción: fallo antes del COMMIT → 500, sin documento y BD sin cambios", { skip: sinPg }, async () => {
    const { id, dir } = await nuevaRecepcion();
    await e.sql(`CREATE TRIGGER zz_fallo_antes BEFORE UPDATE ON core.accion_firma FOR EACH ROW
                 WHEN (NEW.accion_id = '${id}') EXECUTE FUNCTION core.zz_fallo_prueba()`);
    const r = await firmarRecepcion(id);
    assert.equal(r.status, 500, r.texto);
    assert.deepEqual(await estadoRecepcion(id), { archivo: null, firma: "PENDIENTE" });
    assert.deepEqual(listar(dir), []);
  });

  test("F-02 recepción: COMMIT abortado → 500 RESULTADO_INCIERTO, documento CONSERVADO; el reintento publica otro sin sobrescribirlo", { skip: sinPg }, async () => {
    const { id, dir } = await nuevaRecepcion();
    await e.sql(`CREATE CONSTRAINT TRIGGER zz_fallo_commit AFTER UPDATE ON core.accion_firma DEFERRABLE INITIALLY DEFERRED
                 FOR EACH ROW WHEN (NEW.accion_id = '${id}') EXECUTE FUNCTION core.zz_fallo_prueba()`);
    const r = await firmarRecepcion(id);
    assert.equal(r.status, 500, r.texto);
    assert.equal(r.json.codigo, "RESULTADO_INCIERTO");
    assert.deepEqual(await estadoRecepcion(id), { archivo: null, firma: "PENDIENTE" });
    const conservados = listar(dir);
    assert.equal(conservados.length, 1, "documento conservado (huérfano pendiente de conciliación)");
    const huella = leer(path.join(dir, conservados[0]));
    await e.sql(`DROP TRIGGER zz_fallo_commit ON core.accion_firma`);
    const r2 = await firmarRecepcion(id);
    assert.equal(r2.status, 200, r2.texto);
    const final = await estadoRecepcion(id);
    assert.equal(final.firma, "FIRMADO");
    assert.ok(referenciaExiste(final.archivo));
    assert.equal(listar(dir).length, 2, "nombre nuevo: no sobrescribe");
    assert.equal(leer(path.join(dir, conservados[0])), huella, "el documento anterior sigue intacto");
  });

  test("F-02 recepción: COMMIT confirmado con respuesta perdida → 500 RESULTADO_INCIERTO; la BD referencia un documento que EXISTE", { skip: sinPg }, async () => {
    const { id } = await nuevaRecepcion();
    perderRespuestaCommit = true;
    const r = await firmarRecepcion(id);
    perderRespuestaCommit = false;
    assert.equal(r.status, 500, r.texto);
    assert.equal(r.json.codigo, "RESULTADO_INCIERTO");
    const final = await estadoRecepcion(id);
    assert.equal(final.firma, "FIRMADO");
    assert.ok(referenciaExiste(final.archivo), "no se borró el documento confirmado");
    assert.equal((await firmarRecepcion(id)).status, 404, "el reintento ve la recepción ya registrada");
  });

  test("F-02 recepción: dos solicitudes solapadas → una registra, la otra 404; un solo documento, referenciado y existente; sin pérdida de documentos previos", { skip: sinPg }, async () => {
    // La primera queda retenida DENTRO de su transacción, con el documento ya
    // escrito, al empezar su UPDATE (trigger BEFORE de sentencia que espera un
    // cerrojo consultivo de la prueba y no bloquea filas). La segunda se lanza
    // entonces: con el bloqueo acción → firma espera y, al seguir, ya no hay
    // recepción pendiente; sin él registraría una segunda recepción.
    const { id, dir } = await nuevaRecepcion();
    const previo = path.join(dir, "documento-previo-ficticio.pdf");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(previo, "%PDF-1.4\n% DOCUMENTO PREVIO FICTICIO\n");
    const huellaPrevio = leer(previo);
    const [t1, t2] = [await e.sesion(ID.servidor3), await e.sesion(ID.servidor3)];
    const retencion = await conectar(e.bd.nombre);
    const monitor = await conectar(e.bd.nombre);
    try {
      await e.sql(`CREATE SEQUENCE core.zz_retener_turno`);
      await e.sql(`CREATE FUNCTION core.zz_retener_primero() RETURNS trigger LANGUAGE plpgsql AS $$
                   BEGIN
                     IF nextval('core.zz_retener_turno') = 1 THEN PERFORM pg_advisory_xact_lock(4202); END IF;
                     RETURN NULL;
                   END $$`);
      await e.sql(`CREATE TRIGGER zz_fallo_retener BEFORE UPDATE OF archivo_recibido ON core.accion_personal
                   FOR EACH STATEMENT EXECUTE FUNCTION core.zz_retener_primero()`);
      await retencion.query(`SELECT pg_advisory_lock(4202)`);
      const esperando = async (n, salvo) => {
        let resuelta = false;
        salvo?.then(() => (resuelta = true), () => (resuelta = true));
        for (let i = 0; i < 4000; i++) {
          const { rows } = await monitor.query(
            `SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
          );
          if (rows[0].n >= n || resuelta) return;
          await new Promise((r) => setTimeout(r, 2));
        }
        throw new Error("las solicitudes no llegaron a esperar");
      };
      const p1 = firmarRecepcion(id, t1);
      await esperando(1); // la primera, retenida con su documento escrito
      const p2 = firmarRecepcion(id, t2);
      await esperando(2, p2); // la segunda espera (o, sin bloqueo, termina)
      await retencion.query(`SELECT pg_advisory_unlock(4202)`);
      const rs = await Promise.all([p1, p2]);
      assert.deepEqual(rs.map((r) => r.status), [200, 404], rs.map((r) => r.texto).join(" | "));
      const final = await estadoRecepcion(id);
      assert.ok(referenciaExiste(final.archivo));
      assert.deepEqual(listar(dir).filter((f) => f !== "documento-previo-ficticio.pdf"), [path.basename(final.archivo)]);
      assert.equal(leer(previo), huellaPrevio, "sin pérdida de documentos anteriores");
    } finally {
      await retencion.end().catch(() => {});
      await monitor.end().catch(() => {});
      await e.sql(`DROP FUNCTION IF EXISTS core.zz_retener_primero() CASCADE`).catch(() => {});
      await e.sql(`DROP SEQUENCE IF EXISTS core.zz_retener_turno`).catch(() => {});
    }
  });

  // ── F-02: anexos ───────────────────────────────────────────────────
  const ANEXO_ACCION = () => ACCION.borradorServidor2;
  const dirAnexos = async () =>
    path.join(UP, "acciones", (await uno(`SELECT codigo_elaboracion FROM core.accion_personal WHERE id = $1`, [ANEXO_ACCION()])).codigo_elaboracion || ANEXO_ACCION(), "anexos");
  const filasAnexos = async () =>
    (await e.sql(`SELECT id, nombre_archivo FROM core.accion_personal_anexo WHERE accion_personal_id = $1 ORDER BY nombre_archivo`, [ANEXO_ACCION()])).rows;
  const subirAnexo = async (contenido, nombre = "anexo-ficticio.pdf") =>
    multipart(await e.sesion(ID.asistente), `/api/acciones/${ANEXO_ACCION()}/anexos`, nombre, "application/pdf", contenido);
  const pdf = (n) => Buffer.from(`%PDF-1.4\n% ANEXO FICTICIO ${n}\n`);

  test("F-02 anexos: fallo antes del COMMIT → sin fila y sin archivo", { skip: sinPg }, async () => {
    const dir = await dirAnexos();
    const antes = { filas: await filasAnexos(), disco: listar(dir) };
    await e.sql(`CREATE TRIGGER zz_fallo_antes BEFORE INSERT ON core.accion_personal_anexo FOR EACH ROW EXECUTE FUNCTION core.zz_fallo_prueba()`);
    const r = await subirAnexo(pdf("antes"));
    assert.equal(r.status, 400, r.texto);
    assert.deepEqual({ filas: await filasAnexos(), disco: listar(dir) }, antes);
  });

  test("F-02 anexos: COMMIT abortado → RESULTADO_INCIERTO, archivo conservado sin fila; COMMIT confirmado con respuesta perdida → fila y archivo existentes", { skip: sinPg }, async () => {
    const dir = await dirAnexos();
    const filas0 = await filasAnexos();
    const disco0 = listar(dir);
    await e.sql(`CREATE CONSTRAINT TRIGGER zz_fallo_commit AFTER INSERT ON core.accion_personal_anexo DEFERRABLE INITIALLY DEFERRED
                 FOR EACH ROW EXECUTE FUNCTION core.zz_fallo_prueba()`);
    const r = await subirAnexo(pdf("abortado"));
    assert.equal(r.status, 500, r.texto);
    assert.equal(r.json.codigo, "RESULTADO_INCIERTO");
    assert.deepEqual(await filasAnexos(), filas0);
    assert.equal(listar(dir).length, disco0.length + 1, "archivo conservado (huérfano pendiente de conciliación)");
    await e.sql(`DROP TRIGGER zz_fallo_commit ON core.accion_personal_anexo`);

    perderRespuestaCommit = true;
    const r2 = await subirAnexo(pdf("confirmado"));
    perderRespuestaCommit = false;
    assert.equal(r2.status, 500, r2.texto);
    assert.equal(r2.json.codigo, "RESULTADO_INCIERTO");
    const nuevas = (await filasAnexos()).filter((f) => !filas0.some((g) => g.id === f.id));
    assert.equal(nuevas.length, 1, "confirmado en la BD");
    assert.ok(fs.existsSync(path.join(dir, nuevas[0].nombre_archivo)), "la fila referencia un archivo existente");
  });

  test("F-02 anexos: dos subidas simultáneas con el mismo nombre → nombres distintos y ambos contenidos intactos", { skip: sinPg }, async () => {
    const dir = await dirAnexos();
    const filas0 = await filasAnexos();
    const [a, b] = [pdf("simultaneo-a"), pdf("simultaneo-b")];
    const rs = await Promise.all([subirAnexo(a, "mismo-nombre.pdf"), subirAnexo(b, "mismo-nombre.pdf")]);
    for (const r of rs) assert.equal(r.status, 201, r.texto);
    const nuevas = (await filasAnexos()).filter((f) => !filas0.some((g) => g.id === f.id));
    assert.equal(nuevas.length, 2);
    assert.notEqual(nuevas[0].nombre_archivo, nuevas[1].nombre_archivo);
    for (const f of nuevas) assert.match(f.nombre_archivo, /_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pdf$/);
    assert.deepEqual(nuevas.map((f) => leer(path.join(dir, f.nombre_archivo))).sort(), [sha(a), sha(b)].sort());
  });

  test("F-02 eliminación de anexo: COMMIT con resultado incierto → el archivo se CONSERVA (abortado: fila y archivo; confirmado: archivo huérfano, sin referencia rota)", { skip: sinPg }, async () => {
    const dir = await dirAnexos();
    const crear = async () => {
      const r = await subirAnexo(pdf(`para-eliminar-${crypto.randomUUID()}`));
      assert.equal(r.status, 201, r.texto);
      return r.json;
    };
    const a = await crear();
    await e.sql(`CREATE CONSTRAINT TRIGGER zz_fallo_commit AFTER DELETE ON core.accion_personal_anexo DEFERRABLE INITIALLY DEFERRED
                 FOR EACH ROW EXECUTE FUNCTION core.zz_fallo_prueba()`);
    const r = await e.pedir("DELETE", `/api/acciones/${ANEXO_ACCION()}/anexos/${a.id}`, { token: await e.sesion(ID.asistente) });
    assert.equal(r.status, 500, r.texto);
    assert.equal(r.json.codigo, "RESULTADO_INCIERTO");
    assert.ok((await filasAnexos()).some((f) => f.id === a.id), "PostgreSQL revirtió: la fila sigue");
    assert.ok(fs.existsSync(path.join(dir, a.nombre_archivo)), "y su archivo también");
    await e.sql(`DROP TRIGGER zz_fallo_commit ON core.accion_personal_anexo`);

    const b = await crear();
    perderRespuestaCommit = true;
    const r2 = await e.pedir("DELETE", `/api/acciones/${ANEXO_ACCION()}/anexos/${b.id}`, { token: await e.sesion(ID.asistente) });
    perderRespuestaCommit = false;
    assert.equal(r2.status, 500, r2.texto);
    assert.equal(r2.json.codigo, "RESULTADO_INCIERTO");
    assert.ok(!(await filasAnexos()).some((f) => f.id === b.id), "confirmado: la fila ya no existe");
    assert.ok(fs.existsSync(path.join(dir, b.nombre_archivo)), "archivo conservado (huérfano pendiente de conciliación)");
  });

  // ── F-01.1: la firma solo usa versiones CONFIRMADAS ─────────────────
  // Titular: servidor3 (core.servidor), que firma recepciones con su propio
  // certificado. Dos certificados ficticios distintos (CN_ANTERIOR / CN_NUEVO,
  // misma contraseña) permiten saber con cuál se firmó cada documento.
  const SV = () => ID.servidor3.servidorId;
  const FIJO_SV = () => `/uploads/certificados/${SV()}.p12`;
  const estadoSv = () => uno(`SELECT p12_path, p12_activo FROM core.servidor WHERE id = $1`, [SV()]);
  async function prepararServidor() {
    for (const f of propios(SV())) fs.unlinkSync(path.join(CERT_DIR(), f));
    fs.writeFileSync(fijo(SV()), p12);
    await e.sql(`UPDATE core.servidor SET p12_path = $2, p12_activo = true WHERE id = $1`, [SV(), FIJO_SV()]);
  }
  const subirSv = async (contenido, token) =>
    multipart(token ?? (await e.sesion(ID.servidor3)), "/api/firmas/subir-p12", "certificado-ficticio.p12", "application/x-pkcs12", contenido);
  /** Certificado (por su CN ficticio) con que se firmó un documento publicado. */
  function firmadoCon(archivo) {
    const pdf = fs.readFileSync(enDisco(archivo));
    const texto = pdf.toString("latin1");
    const hex = (s) => Buffer.from(s).toString("hex");
    const contiene = (cn) => texto.includes(cn) || texto.toLowerCase().includes(hex(cn));
    const usados = [CN_ANTERIOR, CN_NUEVO].filter(contiene);
    assert.equal(usados.length, 1, `exactamente un certificado ficticio identificable (${usados.join(",")})`);
    return usados[0];
  }
  /** Retiene la carga dentro de su transacción (versión creada, sin COMMIT) y, si `falla`, la hace fallar después. */
  async function retenerCarga({ falla }) {
    await e.sql(`CREATE FUNCTION core.zz_fallo_retener_carga() RETURNS trigger LANGUAGE plpgsql AS $$
                 BEGIN
                   PERFORM pg_advisory_xact_lock(4211);
                   ${falla ? "RAISE EXCEPTION 'fallo inyectado por la prueba (carga retenida)';" : ""}
                   RETURN NULL;
                 END $$`);
    await e.sql(`CREATE TRIGGER zz_fallo_retener_carga BEFORE UPDATE OF p12_activo ON core.servidor
                 FOR EACH STATEMENT EXECUTE FUNCTION core.zz_fallo_retener_carga()`);
  }
  const soltarRetenciones = () =>
    e.sql(`DROP FUNCTION IF EXISTS core.zz_fallo_retener_carga() CASCADE; DROP FUNCTION IF EXISTS core.zz_fallo_retener_firma() CASCADE`).catch(() => {});

  for (const falla of [true, false]) {
    test(`F-01.1 carga primero, firma DURANTE la ventana (versión creada, sin COMMIT) → la firma usa el certificado CONFIRMADO; después la carga ${falla ? "falla antes del COMMIT: todo queda como estaba" : "confirma: las firmas siguientes usan el nuevo"}`, { skip: sinPg }, async () => {
      await prepararServidor();
      const { id: acc1 } = await nuevaRecepcion();
      const retencion = await conectar(e.bd.nombre);
      const monitor = await conectar(e.bd.nombre);
      try {
        await retenerCarga({ falla });
        await retencion.query(`SELECT pg_advisory_lock(4211)`);
        const pCarga = subirSv(p12Nuevo);
        await esperarCerrojos(monitor, 1);
        // Ventana: la versión nueva YA existe en disco, sin confirmar.
        assert.equal(versiones(SV()).length, 1, "versión nueva creada y pendiente");
        assert.equal((await estadoSv()).p12_path, FIJO_SV(), "BD: sigue vigente el anterior");
        const rf = await firmarRecepcion(acc1);
        assert.equal(rf.status, 200, rf.texto);
        assert.equal(firmadoCon(rf.json.archivo), CN_ANTERIOR, "la firma no ve la versión sin confirmar");
        await retencion.query(`SELECT pg_advisory_unlock(4211)`);
        const rc = await pCarga;
        if (falla) {
          assert.equal(rc.status, 500, rc.texto);
          assert.equal((await estadoSv()).p12_path, FIJO_SV());
          assert.deepEqual(propios(SV()), [`${SV()}.p12`], "versión descartada; vigente intacto");
          assert.equal(leer(fijo(SV())), sha(p12));
        } else {
          assert.equal(rc.status, 200, rc.texto);
          assert.equal((await estadoSv()).p12_path, rc.json.p12_path);
          await soltarRetenciones();
          const { id: acc2 } = await nuevaRecepcion();
          const rf2 = await firmarRecepcion(acc2);
          assert.equal(rf2.status, 200, rf2.texto);
          assert.equal(firmadoCon(rf2.json.archivo), CN_NUEVO, "confirmada la sustitución, se firma con la nueva versión");
        }
        assert.ok(referenciaExiste((await estadoRecepcion(acc1)).archivo));
      } finally {
        await retencion.end().catch(() => {});
        await monitor.end().catch(() => {});
        await soltarRetenciones();
        await prepararServidor();
      }
    });
  }

  test("F-01.1 firma primero (ya leyó la referencia confirmada), la carga confirma y retira el anterior → la firma se RECHAZA sin efectos; el reintento firma con el nuevo", { skip: sinPg }, async () => {
    await prepararServidor();
    const { id: acc, dir } = await nuevaRecepcion();
    let leida;
    const referenciaLeida = new Promise((r) => (leida = r));
    let continuar;
    pausaReferencia = { leida, continuar: new Promise((r) => (continuar = r)) };
    try {
      const pFirma = firmarRecepcion(acc);
      await referenciaLeida; // la firma leyó p12_path = anterior y aún no abrió el archivo
      const rc = await subirSv(p12Nuevo);
      assert.equal(rc.status, 200, rc.texto);
      assert.equal(fs.existsSync(fijo(SV())), false, "anterior sustituido y sin referencia: retirado");
      continuar();
      const rf = await pFirma;
      assert.equal(rf.status, 400, rf.texto);
      assert.deepEqual(await estadoRecepcion(acc), { archivo: null, firma: "PENDIENTE" }, "sin efectos en la BD");
      assert.deepEqual(listar(dir), [], "sin documentos");
      const rf2 = await firmarRecepcion(acc);
      assert.equal(rf2.status, 200, rf2.texto);
      assert.equal(firmadoCon(rf2.json.archivo), CN_NUEVO);
    } finally {
      continuar?.();
      await prepararServidor();
    }
  });

  test("F-01.1 firma primero (ya leyó el certificado), la carga confirma antes de que la firma publique → la firma publica con el certificado vigente cuando lo leyó; la carga no la altera", { skip: sinPg }, async () => {
    await prepararServidor();
    const { id: acc } = await nuevaRecepcion();
    const retencion = await conectar(e.bd.nombre);
    const monitor = await conectar(e.bd.nombre);
    try {
      await e.sql(`CREATE FUNCTION core.zz_fallo_retener_firma() RETURNS trigger LANGUAGE plpgsql AS $$
                   BEGIN PERFORM pg_advisory_xact_lock(4212); RETURN NULL; END $$`);
      await e.sql(`CREATE TRIGGER zz_fallo_retener_firma BEFORE UPDATE OF archivo_recibido ON core.accion_personal
                   FOR EACH STATEMENT EXECUTE FUNCTION core.zz_fallo_retener_firma()`);
      await retencion.query(`SELECT pg_advisory_lock(4212)`);
      const pFirma = firmarRecepcion(acc);
      await esperarCerrojos(monitor, 1); // firmado ya, retenida al publicar
      const rc = await subirSv(p12Nuevo);
      assert.equal(rc.status, 200, rc.texto);
      await retencion.query(`SELECT pg_advisory_unlock(4212)`);
      const rf = await pFirma;
      assert.equal(rf.status, 200, rf.texto);
      assert.equal(firmadoCon(rf.json.archivo), CN_ANTERIOR, "material confirmado en el momento de su lectura");
      assert.equal((await estadoSv()).p12_path, rc.json.p12_path, "la carga quedó vigente");
      assert.deepEqual(propios(SV()), [path.basename(rc.json.p12_path)]);
    } finally {
      await retencion.end().catch(() => {});
      await monitor.end().catch(() => {});
      await soltarRetenciones();
      await prepararServidor();
    }
  });

  test("F-01.1 COMMIT abortado (resultado incierto) → la firma posterior usa la versión que la BD referencia (anterior), que existe", { skip: sinPg }, async () => {
    await prepararServidor();
    await e.sql(`CREATE CONSTRAINT TRIGGER zz_fallo_commit_sv AFTER UPDATE ON core.servidor DEFERRABLE INITIALLY DEFERRED
                 FOR EACH ROW WHEN (NEW.id = '${SV()}' AND NEW.p12_activo) EXECUTE FUNCTION core.zz_fallo_prueba()`);
    try {
      const rc = await subirSv(p12Nuevo);
      assert.equal(rc.status, 500, rc.texto);
      assert.equal(rc.json.codigo, "RESULTADO_INCIERTO");
      assert.equal((await estadoSv()).p12_path, FIJO_SV());
      assert.equal(versiones(SV()).length, 1, "versión no confirmada conservada");
      await e.sql(`DROP TRIGGER zz_fallo_commit_sv ON core.servidor`);
      const { id: acc } = await nuevaRecepcion();
      const rf = await firmarRecepcion(acc);
      assert.equal(rf.status, 200, rf.texto);
      assert.equal(firmadoCon(rf.json.archivo), CN_ANTERIOR);
    } finally {
      await prepararServidor();
    }
  });

  test("F-01.1 COMMIT confirmado con respuesta perdida → la firma posterior usa la versión nueva (la que la BD referencia), aunque el anterior siga en disco", { skip: sinPg }, async () => {
    await prepararServidor();
    try {
      perderRespuestaCommit = true;
      const rc = await subirSv(p12Nuevo);
      perderRespuestaCommit = false;
      assert.equal(rc.status, 500, rc.texto);
      assert.equal(rc.json.codigo, "RESULTADO_INCIERTO");
      const bd = await estadoSv();
      assert.match(path.basename(bd.p12_path), VERSION(SV()));
      assert.equal(leer(fijo(SV())), sha(p12), "anterior conservado (huérfano hasta la conciliación)");
      const { id: acc } = await nuevaRecepcion();
      const rf = await firmarRecepcion(acc);
      assert.equal(rf.status, 200, rf.texto);
      assert.equal(firmadoCon(rf.json.archivo), CN_NUEVO);
    } finally {
      perderRespuestaCommit = false;
      await prepararServidor();
    }
  });
});
