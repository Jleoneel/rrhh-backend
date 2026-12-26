import { pool } from "../../db.js";
import { cargoPuedeActuarComo } from "../constants/cargos.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function requireCargo(cargosPermitidos = []) {
  return async (req, res, next) => {
    try {
      const firmanteId = req.user?.firmante_id;

      if (!firmanteId) {
        return res.status(401).json({ message: "No autenticado" });
      }

      // N-01 (01B.1): una sesión de SERVIDOR (sub entero) llegaba a la
      // consulta con un id no UUID y PostgreSQL respondía error → HTTP 500.
      // Los cargos son exclusivos de firmantes: cualquier otra sesión se
      // deniega con 403 antes de consultar la BD.
      if (req.user?.tipo_usuario !== "FIRMANTE" || !UUID_RE.test(String(firmanteId))) {
        return res.status(403).json({
          message: "No autorizado para realizar esta operación",
        });
      }

      const sql = `
        SELECT f.cargo_id, c.rol_sistema = 'ADMINISTRADOR' AS es_admin
        FROM core.firmante f
        LEFT JOIN core.cargo c ON c.id = f.cargo_id
        WHERE f.id = $1
          AND f.activo = true
        LIMIT 1;
      `;
      const { rows } = await pool.query(sql, [firmanteId]);

      if (!rows.length) {
        return res.status(403).json({ message: "Firmante no válido" });
      }

      const cargoId = rows[0].cargo_id;

      // El Administrador del Sistema pasa cualquier requireCargo, sin
      // importar la lista de cargos permitidos que reciba cada ruta —
      // misma fuente de verdad (core.cargo.rol_sistema) que usa el login
      // para decidir es_admin, así no hay que mantener la lista de cargos
      // permitidos de cada endpoint actualizada a mano para incluirlo.
      const esAdmin = rows[0].es_admin === true;

      const autorizado =
        esAdmin ||
        cargosPermitidos.some((cargoPermitido) =>
          cargoPuedeActuarComo(cargoId, cargoPermitido),
        );

      if (!autorizado) {
        return res.status(403).json({
          message: "No autorizado para realizar esta operación",
        });
      }
      req.user.cargo_id = cargoId;

      next();
    } catch (error) {
      console.error("Error validando cargo:", error);
      res.status(500).json({
        message: "Error validando cargo",
      });
    }
  };
}
