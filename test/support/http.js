// Utilidades HTTP compartidas por las pruebas de integración.
// Usa http.request crudo: la ruta se envía tal cual, sin normalización del
// cliente (necesario para probar variantes codificadas de /uploads).
import http from "node:http";
import net from "node:net";
import jwt from "jsonwebtoken";

/** Levanta `app` en 127.0.0.1 con un puerto efímero. */
export async function iniciarServidor(app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    cerrar: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Puerto libre en loopback, para procesos hijos que reciben PORT. */
export async function puertoLibre() {
  const s = net.createServer();
  await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
  const { port } = s.address();
  await new Promise((resolve) => s.close(resolve));
  return port;
}

export function peticion(port, { method = "GET", path, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path, headers },
      (res) => {
        const trozos = [];
        res.on("data", (c) => trozos.push(c));
        res.on("end", () => {
          const texto = Buffer.concat(trozos).toString("utf8");
          let json;
          try { json = JSON.parse(texto); } catch { json = undefined; }
          resolve({ status: res.statusCode, headers: res.headers, texto, json });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** Token firmado con el JWT_SECRET ficticio del entorno de pruebas. */
export function tokenFicticio(payload) {
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: "5m" });
}

// Identidades ficticias, con la forma de los payloads que emite auth.controller.
export const IDENTIDADES = {
  adminUath: {
    sub: "11111111-1111-4111-8111-111111111111",
    cargo_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    nombre: "ADMIN FICTICIO",
    es_admin: true,
    tipo_usuario: "FIRMANTE",
  },
  firmanteUath: {
    sub: "22222222-2222-4222-8222-222222222222",
    cargo_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    nombre: "FIRMANTE FICTICIO",
    es_admin: false,
    tipo_usuario: "FIRMANTE",
  },
  servidor: {
    sub: null,
    nombre: "SERVIDOR FICTICIO",
    es_admin: false,
    tipo_usuario: "SERVIDOR",
    servidor_id: 900001,
    unidad_organica_id: 900,
  },
};
