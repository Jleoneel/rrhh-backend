// N-12 / N-13 — Queda rastro de quién crea, edita, anula o elimina una Acción
// de Personal y de lo que se cancela; al eliminar se conserva una copia.
import "../../support/aislamiento.js";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID, UNIDAD } from "../../support/escenario-auth.js";

describe("auditoría de acciones de personal y de registros eliminados", () => {
  let e, tipo;
  const t = {};
  const SV = ID.servidor3.servidorId;
  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    for (const k of ["asistente", "responsable", "admin", "servidor3", "jefeArea"]) t[k] = await e.sesion(ID[k]);
    tipo = (await e.sql(`SELECT nombre FROM core.tipo_accion WHERE activo AND nombre <> 'Otro' ORDER BY nombre LIMIT 1`)).rows[0].nombre;
  });
  after(() => e?.cerrar());

  const registros = async (recursoId) =>
    (await e.sql(
      `SELECT accion, firmante_id, servidor_actor_id, servidor_afectado_id, detalle, descripcion
         FROM core.auditoria WHERE recurso_id = $1 ORDER BY id`, [String(recursoId)])).rows;
  const crear = async () => {
    const r = await e.pedir("POST", "/api/acciones", {
      token: t.asistente,
      body: { cedula: ID.servidor3.cedula, tipoAccionNombre: tipo, rigeDesde: "2026-06-01", motivo: "Motivo inicial" },
    });
    assert.equal(r.status, 201, r.texto);
    return r.json.accion_id;
  };

  test("crear, editar y eliminar: quién, qué cambió y copia de lo eliminado", { skip: sinPg }, async () => {
    const id = await crear();
    const ed = await e.pedir("PUT", `/api/acciones/${id}`, {
      token: t.asistente, body: { tipoAccionNombre: tipo, rigeDesde: "2026-06-01", motivo: "Motivo corregido" },
    });
    assert.equal(ed.status, 200, ed.texto);
    // Guardar sin cambios no genera un registro.
    await e.pedir("PUT", `/api/acciones/${id}`, {
      token: t.asistente, body: { tipoAccionNombre: tipo, rigeDesde: "2026-06-01", motivo: "Motivo corregido" },
    });
    const del = await e.pedir("DELETE", `/api/acciones/${id}`, { token: t.responsable });
    assert.equal(del.status, 200, del.texto);

    const r = await registros(id);
    assert.deepEqual(r.map((x) => x.accion), ["ACCION_CREADA", "ACCION_EDITADA", "ACCION_ELIMINADA"]);
    assert.ok(r.every((x) => x.servidor_afectado_id === SV && x.servidor_actor_id === null));
    assert.deepEqual(r.map((x) => x.firmante_id), [ID.asistente.id, ID.asistente.id, ID.responsable.id]);
    assert.deepEqual(r[1].detalle.cambios, { motivo: ["Motivo inicial", "Motivo corregido"] });
    assert.equal(r[2].detalle.accion.motivo, "Motivo corregido");
    assert.ok(r[2].detalle.firmas.length > 0, "conserva la cadena de firmas");
  });

  test("una edición rechazada no deja registro; insubsistente sí", { skip: sinPg }, async () => {
    const id = await crear();
    const no = await e.pedir("PUT", `/api/acciones/${id}`, { token: t.asistente, body: { tipoAccionNombre: "No existe", rigeDesde: "2026-06-01" } });
    assert.equal(no.status, 400);
    const r = await e.pedir("PUT", `/api/acciones/${id}/insubsistente`, { token: t.admin, body: { motivo: "Ficticio" } });
    assert.equal(r.status, 200, r.texto);
    const a = await registros(id);
    assert.deepEqual(a.map((x) => x.accion), ["ACCION_CREADA", "ACCION_INSUBSISTENTE"]);
    assert.deepEqual(a[1].detalle, { estado_anterior: "BORRADOR", motivo: "Ficticio" });
  });

  test("numeración: valor anterior y nuevo", { skip: sinPg }, async () => {
    const r = await e.pedir("PUT", "/api/acciones/numeracion", { token: t.admin, body: { restart_with: 5000 } });
    assert.equal(r.status, 200, r.texto);
    const { rows } = await e.sql(`SELECT detalle FROM core.auditoria WHERE accion = 'NUMERACION_CONFIGURADA'`);
    assert.equal(rows.length, 1);
    assert.equal(Number(rows[0].detalle.nuevo), 5000);
  });

  test("permiso y vacación cancelados por un servidor: actor servidor y copia del registro", { skip: sinPg }, async () => {
    const permiso = (await e.sql(
      `INSERT INTO core.permiso_solicitud (servidor_id, permiso_tipo_id, unidad_organica_id, fecha, hora_salida, hora_regreso, horas_solicitadas, motivo, estado)
       SELECT $1, min(id), $2, '2026-05-04', '08:00', '10:00', 2, 'Motivo ficticio', 'PENDIENTE' FROM core.permiso_tipo RETURNING id`,
      [SV, UNIDAD.LABORATORIO])).rows[0].id;
    const vacacion = (await e.sql(
      `INSERT INTO core.vacacion_solicitud (servidor_id, tipo, fecha_inicio, fecha_fin, dias_solicitados, estado)
       VALUES ($1, 'VACACION_PROGRAMADA', '2026-05-04', '2026-05-05', 2, 'PENDIENTE_JEFE') RETURNING id`, [SV])).rows[0].id;
    for (const [ruta, accion, id, campo, valor] of [
      [`/api/permisos/${permiso}/cancelar`, "PERMISO_CANCELADO", permiso, "motivo", "Motivo ficticio"],
      [`/api/permisos/${vacacion}/cancelar-vacacion`, "VACACION_CANCELADA", vacacion, "fecha_inicio", "2026-05-04"],
    ]) {
      const r = await e.pedir("PUT", ruta, { token: t.servidor3 });
      assert.equal(r.status, 200, r.texto);
      const a = (await registros(id)).find((x) => x.accion === accion);
      assert.equal(a.servidor_actor_id, SV);
      assert.equal(a.firmante_id, null);
      assert.equal(a.detalle.registro[campo], valor);
    }
  });

  test("bloque del cronograma eliminado: copia y actor", { skip: sinPg }, async () => {
    const id = (await e.sql(
      `INSERT INTO core.cronograma_vacaciones_bloque (servidor_id, anio, fecha_desde, fecha_hasta, dias)
       VALUES ($1, 2026, '2026-07-01', '2026-07-05', 5) RETURNING id`, [SV])).rows[0].id;
    const r = await e.pedir("DELETE", `/api/cronograma-vacaciones/${id}`, { token: t.jefeArea });
    assert.equal(r.status, 200, r.texto);
    const [a] = await registros(id);
    assert.equal(a.accion, "CRONOGRAMA_ELIMINADO");
    assert.equal(a.firmante_id, ID.jefeArea.id);
    assert.equal(a.detalle.registro.fecha_desde, "2026-07-01");
  });

  test("la consulta de auditoría muestra también lo que hizo un servidor, y filtra por grupo", { skip: sinPg }, async () => {
    const r = await e.pedir("GET", "/api/auditoria?grupo=PERMISOS", { token: t.admin });
    assert.equal(r.status, 200, r.texto);
    const fila = r.json.data.find((x) => x.accion === "PERMISO_CANCELADO");
    assert.equal(fila.firmante_nombre, "SERVIDOR FICTICIO TRES");
    assert.equal(fila.firmante_cargo, "Servidor");
    const acciones = await e.pedir("GET", "/api/auditoria?grupo=ACCIONES&limit=100", { token: t.admin });
    assert.ok(acciones.json.total >= 5);
    assert.ok(acciones.json.data.every((x) => /^(ACCION_|NUMERACION_)/.test(x.accion)));
  });

  test("siempre hay exactamente un actor", { skip: sinPg }, async () => {
    for (const [f, s] of [[null, null], [ID.admin.id, SV]]) {
      await assert.rejects(
        e.sql(`INSERT INTO core.auditoria (accion, firmante_id, servidor_actor_id, descripcion) VALUES ('ACCION_CREADA', $1, $2, 'x')`, [f, s]),
        /ck_auditoria_actor/);
    }
  });
});
