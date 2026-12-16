-- 01B.3 — Seguridad de sesiones (decisión D-05 del PO; T1…T9 ratificadas).
--
-- Dos mecanismos complementarios, ambos en la base de datos:
--
-- 1. SESIÓN INDIVIDUAL (core.sesion): una fila por inicio de sesión. El token
--    lleva su id (`sid`). Permite cerrar ÚNICAMENTE la sesión actual (T3) sin
--    afectar a otros dispositivos. Vigencia absoluta fijada al crearla (T2: 8 h);
--    nunca se amplía. Una sesión revocada no se puede reactivar.
--
-- 2. REVOCACIÓN GLOBAL POR CUENTA (version_sesion): cada sesión guarda la versión
--    de su cuenta al crearse; si la versión de la cuenta cambia, TODAS sus
--    sesiones dejan de ser válidas. Los triggers la incrementan en la misma
--    transacción que el cambio, por cualquier vía de escritura (también la
--    masiva y la directa en la BD):
--    - firmante: cambio de `activo`, `cargo_id` o `password_hash`;
--    - usuario_servidor: cambio de `activo` o de `password_hash`;
--    - baja (o reactivación) del servidor: su cuenta de servidor Y la cuenta de
--      firmante vinculada por número de identificación (T5);
--    - revocación administrativa explícita (T9): incremento en 1.
--    Jefatura (core.unidad_organica) y unidad (asignación → puesto) NO revocan:
--    se recalculan con la BD en cada petición (T4).
--    La versión solo puede incrementarse de uno en uno: nunca decrecer, saltar
--    ni reiniciarse (una escritura manual no puede reactivar sesiones).
--
-- Conservadora: solo DDL; columnas nuevas NOT NULL con DEFAULT constante (sin
-- reescritura de tabla en PostgreSQL >= 11, aunque sí requiere un bloqueo
-- exclusivo breve); ningún dato existente cambia. Compatible con el backend
-- anterior, que no lee estas columnas ni la tabla nueva.

ALTER TABLE core.firmante ADD COLUMN version_sesion bigint DEFAULT 0 NOT NULL;

ALTER TABLE core.firmante
    ADD CONSTRAINT ck_firmante_version_sesion CHECK (version_sesion >= 0);

ALTER TABLE core.usuario_servidor ADD COLUMN version_sesion bigint DEFAULT 0 NOT NULL;

ALTER TABLE core.usuario_servidor
    ADD CONSTRAINT ck_usuario_servidor_version_sesion CHECK (version_sesion >= 0);

CREATE TABLE core.sesion (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tipo_usuario text NOT NULL,
    firmante_id uuid,
    usuario_servidor_id integer,
    version_cuenta bigint NOT NULL,
    creada_en timestamp with time zone DEFAULT now() NOT NULL,
    expira_en timestamp with time zone NOT NULL,
    revocada_en timestamp with time zone,
    motivo_revocacion text,
    CONSTRAINT sesion_pkey PRIMARY KEY (id),
    CONSTRAINT ck_sesion_tipo CHECK (tipo_usuario = ANY (ARRAY['FIRMANTE'::text, 'SERVIDOR'::text])),
    CONSTRAINT ck_sesion_cuenta CHECK (
        (tipo_usuario = 'FIRMANTE'::text AND firmante_id IS NOT NULL AND usuario_servidor_id IS NULL)
        OR (tipo_usuario = 'SERVIDOR'::text AND usuario_servidor_id IS NOT NULL AND firmante_id IS NULL)),
    CONSTRAINT ck_sesion_vigencia CHECK (expira_en > creada_en),
    CONSTRAINT ck_sesion_version CHECK (version_cuenta >= 0),
    CONSTRAINT ck_sesion_revocacion CHECK ((revocada_en IS NULL) = (motivo_revocacion IS NULL))
);

ALTER TABLE core.sesion
    ADD CONSTRAINT sesion_firmante_id_fkey FOREIGN KEY (firmante_id) REFERENCES core.firmante(id) ON DELETE CASCADE;

ALTER TABLE core.sesion
    ADD CONSTRAINT sesion_usuario_servidor_id_fkey FOREIGN KEY (usuario_servidor_id) REFERENCES core.usuario_servidor(id) ON DELETE CASCADE;

CREATE INDEX idx_sesion_firmante_id ON core.sesion USING btree (firmante_id);

CREATE INDEX idx_sesion_usuario_servidor_id ON core.sesion USING btree (usuario_servidor_id);

COMMENT ON TABLE core.sesion IS 'Sesiones individuales (01B.3, D-05). El token lleva su id. Válida solo si no está revocada, no ha expirado y su version_cuenta coincide con la version_sesion vigente de la cuenta.';

-- Una sesión es inmutable salvo para revocarse (una sola vez) o acortarse.
CREATE FUNCTION core.fn_proteger_sesion() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tipo_usuario IS DISTINCT FROM OLD.tipo_usuario
     OR NEW.firmante_id IS DISTINCT FROM OLD.firmante_id
     OR NEW.usuario_servidor_id IS DISTINCT FROM OLD.usuario_servidor_id
     OR NEW.version_cuenta IS DISTINCT FROM OLD.version_cuenta
     OR NEW.creada_en IS DISTINCT FROM OLD.creada_en
     OR NEW.expira_en > OLD.expira_en
     OR (OLD.revocada_en IS NOT NULL AND (NEW.revocada_en IS DISTINCT FROM OLD.revocada_en
                                          OR NEW.motivo_revocacion IS DISTINCT FROM OLD.motivo_revocacion)) THEN
    RAISE EXCEPTION 'core.sesion: solo se admite revocar (una vez) o acortar una sesión'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_proteger_sesion BEFORE UPDATE ON core.sesion FOR EACH ROW EXECUTE FUNCTION core.fn_proteger_sesion();

CREATE FUNCTION core.fn_version_sesion_firmante() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.activo IS DISTINCT FROM OLD.activo
     OR NEW.cargo_id IS DISTINCT FROM OLD.cargo_id
     OR NEW.password_hash IS DISTINCT FROM OLD.password_hash THEN
    NEW.version_sesion := OLD.version_sesion + 1;
  ELSIF NEW.version_sesion IS DISTINCT FROM OLD.version_sesion
        AND NEW.version_sesion IS DISTINCT FROM OLD.version_sesion + 1 THEN
    RAISE EXCEPTION 'core.firmante.version_sesion solo puede incrementarse en 1'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_version_sesion_firmante BEFORE UPDATE ON core.firmante FOR EACH ROW EXECUTE FUNCTION core.fn_version_sesion_firmante();

CREATE FUNCTION core.fn_version_sesion_usuario_servidor() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.activo IS DISTINCT FROM OLD.activo OR NEW.password_hash IS DISTINCT FROM OLD.password_hash THEN
    NEW.version_sesion := OLD.version_sesion + 1;
  ELSIF NEW.version_sesion IS DISTINCT FROM OLD.version_sesion
        AND NEW.version_sesion IS DISTINCT FROM OLD.version_sesion + 1 THEN
    RAISE EXCEPTION 'core.usuario_servidor.version_sesion solo puede incrementarse en 1'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_version_sesion_usuario_servidor BEFORE UPDATE ON core.usuario_servidor FOR EACH ROW EXECUTE FUNCTION core.fn_version_sesion_usuario_servidor();

-- T5: la baja (o reactivación) del servidor revoca su cuenta de servidor y la
-- cuenta de firmante vinculada (misma identificación).
CREATE FUNCTION core.fn_revocar_sesiones_baja_servidor() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.activo IS DISTINCT FROM OLD.activo THEN
    UPDATE core.usuario_servidor SET version_sesion = version_sesion + 1 WHERE servidor_id = NEW.id;
    IF NEW.numero_identificacion IS NOT NULL THEN
      UPDATE core.firmante SET version_sesion = version_sesion + 1
       WHERE numero_identificacion = NEW.numero_identificacion;
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_revocar_sesiones_baja_servidor AFTER UPDATE OF activo ON core.servidor FOR EACH ROW EXECUTE FUNCTION core.fn_revocar_sesiones_baja_servidor();
