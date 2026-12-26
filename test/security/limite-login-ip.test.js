// N-11 — El límite de intentos por red usa la dirección real que envía nginx,
// y solo si la conexión viene de un proxy de confianza.
import "../support/aislamiento.js";

import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { ipDelCliente, loginLimitPorIp } from "../../src/shared/middleware/loginRateLimit.middleware.js";

async function conApp(confianza, f) {
  const app = express();
  app.set("trust proxy", confianza);
  app.post("/login", loginLimitPorIp, (req, res) => res.status(401).json({ ip: ipDelCliente(req) }));
  const srv = app.listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const pedir = (ip) =>
    fetch(`http://127.0.0.1:${srv.address().port}/login`, { method: "POST", headers: ip ? { "X-Real-IP": ip } : {} });
  try {
    await f(pedir);
  } finally {
    await new Promise((r) => srv.close(r));
  }
}

test("tras el proxy: 30 fallos de un equipo lo bloquean a él y no al resto", async () => {
  await conApp("loopback", async (pedir) => {
    for (let i = 0; i < 30; i++) assert.equal((await pedir("192.168.5.10")).status, 401);
    assert.equal((await pedir("192.168.5.10")).status, 429);
    assert.equal((await pedir("192.168.5.11")).status, 401);
  });
});

test("la cabecera se ignora si no viene de un proxy de confianza o no es una IP", async () => {
  await conApp("10.99.0.1", async (pedir) => {
    assert.match((await (await pedir("192.168.5.20")).json()).ip, /127\.0\.0\.1/);
  });
  await conApp("loopback", async (pedir) => {
    assert.match((await (await pedir("no-es-una-ip")).json()).ip, /127\.0\.0\.1/);
  });
});
