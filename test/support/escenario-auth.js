// Escenario de autenticación/autorización (Fase 02C.1).
//
// Prepara, sobre el PostgreSQL EFÍMERO validado por el guardián, una base
// nueva con baseline + fixtures ficticios + las identidades de este archivo,
// apunta el pool de la aplicación REAL a esa base y levanta crearApp() en
// 127.0.0.1. Cada archivo de prueba es un proceso propio: su base y su pool
// no se comparten con otros archivos.
//
// Todo es ficticio:
// - Cédulas con prefijo 99; correos .test; nombres con la marca FICTICIO.
// - Contraseña de todas las cuentas: "Ficticia#2026" (mismo hash bcrypt que
//   db/fixtures/0001_ficticios.sql).
// - Los UUID de cargo de UATH son los que el código ya fija como constantes
//   en src/shared/constants/cargos.js (no son datos personales); el resto
//   usa el patrón 00000000-0000-4000-8000-….
// - El cargo administrador es el del fixture (su id es el ADMIN_CARGO_ID
//   ficticio del guardián, que la aplicación ya no lee: usa cargo.rol_sistema). Se renombra a "ADMINISTRADOR DEL SISTEMA", el
//   nombre con el que el código lo busca (firmantes.controller.js). Supuesto
//   documentado en el informe 02C.1: en producción ADMIN_CARGO_ID apunta al
//   cargo con ese nombre.
import { aislamiento } from "./aislamiento.js";
import jwt from "jsonwebtoken";
import { prepararBd, conectar } from "./bd.js";
import { iniciarServidor, peticion } from "./http.js";
import { CARGO_IDS, CARGO_NOMBRES } from "../../src/shared/constants/cargos.js";

export const CLAVE = "Ficticia#2026";
const HASH = "$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG";
const uid = (sufijo) => `00000000-0000-4000-8000-${sufijo.padStart(12, "0")}`;

export const CARGO = {
  ADMIN: aislamiento.pg ? process.env.ADMIN_CARGO_ID : null,
  ASISTENTE_UATH: CARGO_IDS.ASISTENTE_UATH,
  AUXILIAR_UATH: CARGO_IDS.AUXILIAR_UATH,
  ANALISTA_TH: CARGO_IDS.ANALISTA_TALENTO_HUMANO,
  RESPONSABLE_UATH: CARGO_IDS.RESPONSABLE_UATH,
  JEFE_AREA: uid("c010"),
  GERENTE: uid("c011"),
  DIRECTOR_FIXTURE: uid("c003"),
};

export const UNIDAD = { DIRECCION: uid("d001"), ENFERMERIA: uid("d002"), LABORATORIO: uid("d003") };

/** Identidades: cédula, id en BD y para qué sirven. */
export const ID = {
  // Fixtures (db/fixtures/0001_ficticios.sql)
  admin: { cedula: "9999999901", id: uid("f001") }, // cargo con rol ADMINISTRADOR
  director: { cedula: "9999999902", id: uid("f002") }, // jefe de DIRECCION y ENFERMERIA
  analistaFixture: { cedula: "9999999903", id: uid("f003") }, // debe cambiar clave; credencial temporal VIGENTE (01B.4C)
  firmanteInactivo: { cedula: "9999999904", id: uid("f004") },
  servidor1: { cedula: "9999999911", servidorId: uid("5001") }, // ENFERMERIA
  servidor2: { cedula: "9999999912", servidorId: uid("5002") }, // DIRECCION (01B.4C: cuenta ACTIVA, ver I-03)
  servidorBaja: { cedula: "9999999913", servidorId: uid("5003") },
  // Escenario 02C.1
  asistente: { cedula: "9999999921", id: uid("f101") },
  responsable: { cedula: "9999999922", id: uid("f102") },
  auxiliar: { cedula: "9999999923", id: uid("f103") }, // equivalente de ASISTENTE_UATH
  jefeArea: { cedula: "9999999924", id: uid("f104") }, // JEFE DE AREA de LABORATORIO (no UATH)
  gerente: { cedula: "9999999925", id: uid("f105") },
  asistente2: { cedula: "9999999926", id: uid("f106") }, // ASISTENTE para pruebas que alteran su cuenta
  servidorCuentaInactiva: { cedula: "9999999915", servidorId: uid("5005") },
  servidor3: { cedula: "9999999916", servidorId: uid("5006") }, // LABORATORIO
};

export const ACCION = {
  borradorServidor2: uid("ac01"), // BORRADOR, servidor2, con propuesta
  borradorServidor1: uid("ac02"), // BORRADOR, servidor1
  enFirmaServidor2: uid("ac03"), // EN_FIRMA, servidor2
};

const SQL_ESCENARIO = `
SET search_path = core, public;

UPDATE cargo SET nombre = 'ADMINISTRADOR DEL SISTEMA', rol_sistema = 'ADMINISTRADOR' WHERE id = '${process.env.ADMIN_CARGO_ID}';
INSERT INTO cargo (id, nombre) VALUES
  ('${CARGO.ASISTENTE_UATH}', '${CARGO_NOMBRES.ASISTENTE_UATH}'),
  ('${CARGO.AUXILIAR_UATH}', '${CARGO_NOMBRES.AUXILIAR_UATH}'),
  ('${CARGO.ANALISTA_TH}', '${CARGO_NOMBRES.ANALISTA_TALENTO_HUMANO}'),
  ('${CARGO.RESPONSABLE_UATH}', '${CARGO_NOMBRES.RESPONSABLE_UATH}'),
  ('${CARGO.JEFE_AREA}', 'JEFE DE AREA'),
  ('${CARGO.GERENTE}', 'GERENTE HOSPITALARIO ENCARGADO');
UPDATE cargo SET rol_sistema = 'JEFE_AREA' WHERE id = '${CARGO.JEFE_AREA}';
UPDATE cargo SET rol_sistema = 'GERENTE' WHERE id = '${CARGO.GERENTE}';

INSERT INTO firmante (id, nombre, numero_identificacion, cargo_id, password_hash, email, debe_cambiar_password, activo) VALUES
  ('${ID.asistente.id}', 'ASISTENTE UATH FICTICIO', '${ID.asistente.cedula}', '${CARGO.ASISTENTE_UATH}', '${HASH}', 'asistente@sith.test', false, true),
  ('${ID.responsable.id}', 'RESPONSABLE UATH FICTICIO', '${ID.responsable.cedula}', '${CARGO.RESPONSABLE_UATH}', '${HASH}', 'responsable@sith.test', false, true),
  ('${ID.auxiliar.id}', 'AUXILIAR UATH FICTICIO', '${ID.auxiliar.cedula}', '${CARGO.AUXILIAR_UATH}', '${HASH}', 'auxiliar@sith.test', false, true),
  ('${ID.jefeArea.id}', 'JEFE DE AREA FICTICIO', '${ID.jefeArea.cedula}', '${CARGO.JEFE_AREA}', '${HASH}', 'jefearea@sith.test', false, true),
  ('${ID.gerente.id}', 'GERENTE FICTICIO', '${ID.gerente.cedula}', '${CARGO.GERENTE}', '${HASH}', 'gerente@sith.test', false, true),
  ('${ID.asistente2.id}', 'ASISTENTE UATH DOS FICTICIO', '${ID.asistente2.cedula}', '${CARGO.ASISTENTE_UATH}', '${HASH}', 'asistente2@sith.test', false, true);

INSERT INTO unidad_organica (id, codigo_legacy, nombre, origen, jefe_id, jefe_superior_id, unidad_padre_id) VALUES
  ('${UNIDAD.LABORATORIO}', 'UO-F003', 'UNIDAD FICTICIA DE LABORATORIO', 'manual', '${ID.jefeArea.id}', '${ID.gerente.id}', '${UNIDAD.DIRECCION}');

INSERT INTO puesto (id, regimen_laboral_id, partida_individual, estado_puesto, grado, rmu_puesto,
                    unidad_organica_id, denominacion_puesto_id, origen, escala_ocupacional_id, nivel_gestion_id,
                    modalidad_laboral, codigo_modalidad_laboral) VALUES
  ('${uid("e0004")}', '${uid("a001")}', 'PF-0004', 'OCUPADO', '7', 1000.00, '${UNIDAD.LABORATORIO}', '${uid("a302")}', 'manual',
   '${uid("a101")}', '${uid("a201")}', 'NOMBRAMIENTO FICTICIO', 'MF-1');

INSERT INTO servidor (id, numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo) VALUES
  ('${ID.servidorCuentaInactiva.servidorId}', '${ID.servidorCuentaInactiva.cedula}', 'SERVIDOR FICTICIO CUENTA INACTIVA', 'ACTIVO', 'manual', 'servidor5@sith.test', '2021-02-01', 30, true),
  ('${ID.servidor3.servidorId}', '${ID.servidor3.cedula}', 'SERVIDOR FICTICIO TRES', 'ACTIVO', 'manual', 'servidor6@sith.test', '2022-04-01', 30, true);

INSERT INTO asignacion_puesto (puesto_id, servidor_id, fecha_inicio, estado) VALUES
  ('${uid("e0004")}', '${ID.servidor3.servidorId}', '2022-04-01', 'ACTIVA');

INSERT INTO usuario_servidor (servidor_id, password_hash, activo, debe_cambiar_password) VALUES
  ('${ID.servidorCuentaInactiva.servidorId}', '${HASH}', false, false),
  ('${ID.servidor3.servidorId}', '${HASH}', true, false);

INSERT INTO saldo_permiso (servidor_id, horas_totales, horas_usadas, fecha_ingreso) VALUES
  ('${ID.servidor3.servidorId}', 120, 16, '2022-04-01');

INSERT INTO accion_personal (id, tipo_accion_id, servidor_id, puesto_id, motivo, estado) VALUES
  ('${ACCION.borradorServidor2}', '${uid("b002")}', '${ID.servidor2.servidorId}', '${uid("e0002")}', 'MOTIVO FICTICIO', 'BORRADOR'),
  ('${ACCION.borradorServidor1}', '${uid("b001")}', '${ID.servidor1.servidorId}', '${uid("e0001")}', 'MOTIVO FICTICIO', 'BORRADOR'),
  ('${ACCION.enFirmaServidor2}', '${uid("b001")}', '${ID.servidor2.servidorId}', '${uid("e0002")}', 'MOTIVO FICTICIO', 'EN_FIRMA');

INSERT INTO accion_situacion_propuesta (accion_id, unidad_organica_id, denominacion_puesto_id, escala_ocupacional_id,
                                        lugar_trabajo, grado, rmu_puesto, partida_individual) VALUES
  ('${ACCION.borradorServidor2}', '${UNIDAD.DIRECCION}', '${uid("a301")}', '${uid("a101")}', 'LUGAR FICTICIO', '5', 900.00, 'PF-0002');

RESET search_path;

-- 01B.4C (I-03): las identidades OPERATIVAS de las regresiones no pueden
-- quedar restringidas por tener pendiente el cambio de contraseña. servidor2
-- (fixture: debe_cambiar_password = true) pasa a cuenta activa; el fixture no
-- se modifica (test/db/fixtures.test.js sigue comprobando su valor).
-- analistaFixture sigue debiendo cambiar su clave, con una credencial
-- temporal VIGENTE: es la identidad restringida de referencia.
UPDATE core.usuario_servidor SET debe_cambiar_password = false WHERE servidor_id = '${ID.servidor2.servidorId}';
UPDATE core.firmante SET credencial_expira_en = now() + interval '72 hours' WHERE id = '${ID.analistaFixture.id}';
`;

/**
 * Prepara la base, apunta la app real a ella y la levanta.
 * Debe llamarse ANTES de cualquier import de src/db.js en el archivo.
 */
export async function iniciarEscenario() {
  const bd = await prepararBd({ fixtures: true });
  let pool;
  let srv;
  const consulta = await conectar(bd.nombre);
  try {
    await consulta.query(SQL_ESCENARIO);
    // El pool de src/db.js lee DATABASE_URL al importarse por primera vez.
    process.env.DATABASE_URL = bd.url;
    ({ pool } = await import("../../src/db.js"));
    const { cargarRolesCargo } = await import("../../src/shared/autorizacion/rolesCargo.js");
    await cargarRolesCargo();
    const { crearApp } = await import("../../src/app.js");
    srv = await iniciarServidor(crearApp());
  } catch (e) {
    await consulta.end().catch(() => {});
    await pool?.end().catch(() => {});
    await bd.eliminar();
    throw e;
  }

  async function pedir(method, ruta, { token, body, headers = {} } = {}) {
    const h = { ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    let cuerpo;
    if (body !== undefined) {
      h["content-type"] = "application/json";
      cuerpo = JSON.stringify(body);
    }
    return peticion(srv.port, { method, path: ruta, headers: h, body: cuerpo });
  }

  async function login(identidad, clave = CLAVE) {
    const cedula = typeof identidad === "string" ? identidad : identidad.cedula;
    const r = await pedir("POST", "/api/auth/login", { body: { cedula, password: clave } });
    return { ...r, token: r.json?.token, claims: r.json?.token ? jwt.decode(r.json.token) : undefined };
  }

  /** Token de una sesión válida; falla la prueba si el login no da 200. */
  async function sesion(identidad, clave = CLAVE) {
    const r = await login(identidad, clave);
    if (r.status !== 200 || !r.token) {
      throw new Error(`login ficticio de ${identidad.cedula ?? identidad} falló: ${r.status} ${r.texto}`);
    }
    return r.token;
  }

  /**
   * 01B.3: ¿sigue vigente la sesión de este token? (misma regla que
   * requireAuth, consultada directamente en la BD de la prueba).
   */
  async function vigente(token) {
    const sid = jwt.decode(token)?.sid;
    if (!sid) return false;
    const { rows } = await consulta.query(
      `SELECT 1 FROM core.sesion s
         LEFT JOIN core.firmante f ON f.id = s.firmante_id
         LEFT JOIN core.usuario_servidor us ON us.id = s.usuario_servidor_id
         LEFT JOIN core.servidor sv ON sv.id = us.servidor_id
        WHERE s.id = $1 AND s.revocada_en IS NULL AND s.expira_en > now()
          AND CASE WHEN s.tipo_usuario = 'FIRMANTE' THEN f.activo AND f.version_sesion = s.version_cuenta
                   ELSE us.activo AND sv.activo AND us.version_sesion = s.version_cuenta END`,
      [sid],
    );
    return rows.length === 1;
  }

  /**
   * Renueva (nuevo login) SOLO las sesiones de `tokens` que una prueba anterior
   * revocó de forma legítima (cambio de contraseña o de estado de la cuenta y
   * su restauración). Se usa entre pruebas, nunca dentro de una aserción.
   */
  async function renovarRevocadas(tokens, identidades = ID) {
    for (const k of Object.keys(tokens)) {
      if (!(await vigente(tokens[k]))) tokens[k] = await sesion(identidades[k]);
    }
  }

  return {
    port: srv.port,
    bd,
    sql: (texto, params) => consulta.query(texto, params),
    pedir,
    login,
    sesion,
    vigente,
    renovarRevocadas,
    async cerrar() {
      await srv.cerrar();
      await pool.end();
      await consulta.end();
      await bd.eliminar();
    },
  };
}
