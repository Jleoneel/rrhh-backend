-- SITH 2.0 — Baseline de esquema (solo DDL, sin datos).
-- Fuente: instancia PostgreSQL 18.7 local (clúster 18/main, base gestion_rrhh_dev), volcado del 2026-12-14
-- Generado con: pg_dump --schema-only --no-owner --no-privileges
-- Sanitizado con: db/herramientas/sanitizar-baseline.js (solo elimina \restrict/\unrestrict).
-- NO EDITAR: cualquier cambio estructural va en db/migrations/NNNN_nombre.sql.
-- Equivalencia con producción: NO verificada (ver ADR-003).
--
-- PostgreSQL database dump
--


-- Dumped from database version 18.7 (Ubuntu 18.7-0ubuntu0.26.04.1)
-- Dumped by pg_dump version 18.7 (Ubuntu 18.7-0ubuntu0.26.04.1)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: core; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA core;


--
-- Name: staging; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA staging;


--
-- Name: pg_trgm; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA core;


--
-- Name: EXTENSION pg_trgm; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION pg_trgm IS 'text similarity measurement and index searching based on trigrams';


--
-- Name: pgcrypto; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;


--
-- Name: EXTENSION pgcrypto; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION pgcrypto IS 'cryptographic functions';


--
-- Name: fn_set_numero_elaboracion(); Type: FUNCTION; Schema: core; Owner: -
--

CREATE FUNCTION core.fn_set_numero_elaboracion() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  anio TEXT;
BEGIN
  anio := EXTRACT(YEAR FROM CURRENT_DATE)::TEXT;

  IF NEW.numero_elaboracion IS NULL THEN
    NEW.numero_elaboracion := nextval('core.seq_accion_numero_elaboracion');
  END IF;
  
  NEW.codigo_elaboracion := 'UATH-HPVCB-' || anio || '-' || lpad(NEW.numero_elaboracion::TEXT, 3, '0');

  RETURN NEW;
END;
$$;


--
-- Name: set_updated_at(); Type: FUNCTION; Schema: core; Owner: -
--

CREATE FUNCTION core.set_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;


--
-- Name: sync_distributivo(); Type: FUNCTION; Schema: core; Owner: -
--

CREATE FUNCTION core.sync_distributivo() RETURNS jsonb
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_unidad_upsert int := 0;
  v_denom_upsert int := 0;
  v_escala_upsert int := 0;
  v_regimen_upsert int := 0;
  v_servidor_upsert int := 0;
  v_puesto_upsert int := 0;
  v_asig_cerradas int := 0;
  v_asig_cerradas_manual int := 0;
  v_asig_creadas int := 0;
  v_ocupados_aptos int := 0;
BEGIN
  -- 0) AIRBAG
  SELECT COUNT(*)
  INTO v_ocupados_aptos
  FROM staging.stg_puestos_excel_raw r
  WHERE UPPER(BTRIM(r.estado_puesto)) = 'OCUPADO'
    AND UPPER(BTRIM(r.estado_servidor)) IN ('ACTIVO', 'NOMBRAMIENTO PROVISIONAL');

  IF v_ocupados_aptos = 0 THEN
    RAISE EXCEPTION 'Sync cancelado: staging no contiene filas OCUPADO con estado_servidor apto.';
  END IF;

  -- 1) CATÁLOGOS
  INSERT INTO core.unidad_organica (codigo_legacy, nombre)
  SELECT DISTINCT
    NULLIF(BTRIM(codigo_unidad_organica), ''),
    NULLIF(BTRIM(unidad_organica), '')
  FROM staging.stg_puestos_excel_raw
  WHERE NULLIF(BTRIM(codigo_unidad_organica), '') IS NOT NULL
  ON CONFLICT (codigo_legacy)
  DO UPDATE SET nombre = EXCLUDED.nombre;
  GET DIAGNOSTICS v_unidad_upsert = ROW_COUNT;

  INSERT INTO core.denominacion_puesto (codigo_legacy, nombre)
  SELECT DISTINCT
    NULLIF(BTRIM(codigo_denominacion_puesto), ''),
    NULLIF(BTRIM(denominacion_puesto), '')
  FROM staging.stg_puestos_excel_raw
  WHERE NULLIF(BTRIM(codigo_denominacion_puesto), '') IS NOT NULL
  ON CONFLICT (codigo_legacy)
  DO UPDATE SET nombre = EXCLUDED.nombre;
  GET DIAGNOSTICS v_denom_upsert = ROW_COUNT;

  INSERT INTO core.escala_ocupacional (codigo, nombre)
  SELECT DISTINCT
    NULLIF(BTRIM(codigo_escala_ocupacional), ''),
    NULLIF(BTRIM(escala_ocupacional), '')
  FROM staging.stg_puestos_excel_raw
  WHERE NULLIF(BTRIM(codigo_escala_ocupacional), '') IS NOT NULL
  ON CONFLICT (codigo)
  DO UPDATE SET nombre = EXCLUDED.nombre;
  GET DIAGNOSTICS v_escala_upsert = ROW_COUNT;

  INSERT INTO core.regimen_laboral (codigo, nombre, origen)
  SELECT DISTINCT
    NULLIF(BTRIM(codigo_regimen_laboral), ''),
    NULLIF(BTRIM(regimen_laboral), ''),
    TRUE
  FROM staging.stg_puestos_excel_raw
  WHERE NULLIF(BTRIM(codigo_regimen_laboral), '') IS NOT NULL
  ON CONFLICT (codigo)
  DO UPDATE SET nombre = EXCLUDED.nombre;
  GET DIAGNOSTICS v_regimen_upsert = ROW_COUNT;

  -- 2) SERVIDOR → solo OCUPADO y ACTIVO/NOMBRAMIENTO PROVISIONAL
  INSERT INTO core.servidor (
    tipo_identificacion, numero_identificacion, nombres,
    estado_servidor, origen, provincia, canton, codigo_canton
  )
  SELECT DISTINCT
    NULLIF(BTRIM(tipo_identificacion), ''),
    NULLIF(BTRIM(numero_identificacion), ''),
    NULLIF(BTRIM(nombres), ''),
    NULLIF(BTRIM(estado_servidor), ''),
    'EXCEL',
    NULLIF(BTRIM(provincia), ''),
    NULLIF(BTRIM(canton), ''),
    NULLIF(BTRIM(codigo_canton), '')
  FROM staging.stg_puestos_excel_raw
  WHERE NULLIF(BTRIM(numero_identificacion), '') IS NOT NULL
    AND UPPER(BTRIM(estado_puesto)) = 'OCUPADO'
    AND UPPER(BTRIM(estado_servidor)) IN ('ACTIVO', 'NOMBRAMIENTO PROVISIONAL')
  ON CONFLICT (numero_identificacion)
  DO UPDATE SET
    tipo_identificacion = EXCLUDED.tipo_identificacion,
    nombres             = EXCLUDED.nombres,
    estado_servidor     = EXCLUDED.estado_servidor,
    provincia           = EXCLUDED.provincia,
    canton              = EXCLUDED.canton,
    codigo_canton       = EXCLUDED.codigo_canton;
  GET DIAGNOSTICS v_servidor_upsert = ROW_COUNT;

  -- 3) PUESTO
  WITH src AS (
    SELECT DISTINCT ON (
      rl.id,
      NULLIF(BTRIM(r.codigo_modalidad_laboral), ''),
      NULLIF(BTRIM(r.partida_individual), ''),
      dp.id
    )
      rl.id AS regimen_laboral_id,
      NULLIF(BTRIM(r.codigo_modalidad_laboral), '') AS codigo_modalidad_laboral,
      NULLIF(BTRIM(r.modalidad_laboral), '') AS modalidad_laboral,
      NULLIF(BTRIM(r.partida_individual), '') AS partida_individual,
      NULLIF(BTRIM(r.estado_puesto), '') AS estado_puesto,
      NULLIF(BTRIM(r.grado), '')::int AS grado,
      REPLACE(NULLIF(BTRIM(r.rmu_puesto), ''), ',', '')::numeric(12,2) AS rmu_puesto,
      uo.id AS unidad_organica_id,
      dp.id AS denominacion_puesto_id,
      eo.id AS escala_ocupacional_id,
      (SELECT id FROM core.nivel_gestion WHERE nombre = 'SEGUNDO NIVEL DE GESTION' LIMIT 1) AS nivel_gestion_id
    FROM staging.stg_puestos_excel_raw r
    JOIN core.regimen_laboral rl
      ON rl.codigo = NULLIF(BTRIM(r.codigo_regimen_laboral), '')
    LEFT JOIN core.unidad_organica uo
      ON uo.codigo_legacy = NULLIF(BTRIM(r.codigo_unidad_organica), '')
    LEFT JOIN core.denominacion_puesto dp
      ON dp.codigo_legacy = NULLIF(BTRIM(r.codigo_denominacion_puesto), '')
    LEFT JOIN core.escala_ocupacional eo
      ON eo.codigo = NULLIF(BTRIM(r.codigo_escala_ocupacional), '')
    WHERE NULLIF(BTRIM(r.partida_individual), '') IS NOT NULL
      AND NULLIF(BTRIM(r.codigo_modalidad_laboral), '') IS NOT NULL
    ORDER BY
      rl.id,
      NULLIF(BTRIM(r.codigo_modalidad_laboral), ''),
      NULLIF(BTRIM(r.partida_individual), ''),
      dp.id,
      CASE UPPER(BTRIM(r.estado_servidor))
        WHEN 'ACTIVO' THEN 1
        WHEN 'NOMBRAMIENTO PROVISIONAL' THEN 2
        WHEN 'FALLECIDO' THEN 9
        ELSE 5
      END,
      CASE UPPER(BTRIM(r.estado_puesto))
        WHEN 'OCUPADO' THEN 1
        WHEN 'VACANTE' THEN 2
        ELSE 9
      END,
      TO_TIMESTAMP(NULLIF(BTRIM(r.fecha_fin), ''), 'DD/MM/YYYY HH24:MI') DESC NULLS LAST,
      TO_TIMESTAMP(NULLIF(BTRIM(r.fecha_inicio), ''), 'DD/MM/YYYY HH24:MI') DESC NULLS LAST
  )
  INSERT INTO core.puesto (
    regimen_laboral_id, codigo_modalidad_laboral, modalidad_laboral,
    partida_individual, estado_puesto, grado, rmu_puesto,
    unidad_organica_id, denominacion_puesto_id, escala_ocupacional_id, nivel_gestion_id, origen
  )
  SELECT
    regimen_laboral_id, codigo_modalidad_laboral, modalidad_laboral,
    partida_individual, estado_puesto, grado, rmu_puesto,
    unidad_organica_id, denominacion_puesto_id, escala_ocupacional_id, nivel_gestion_id,
    'EXCEL'
  FROM src
  ON CONFLICT (regimen_laboral_id, codigo_modalidad_laboral, partida_individual, denominacion_puesto_id)
  DO UPDATE SET
    modalidad_laboral      = EXCLUDED.modalidad_laboral,
    estado_puesto          = EXCLUDED.estado_puesto,
    grado                  = EXCLUDED.grado,
    rmu_puesto             = EXCLUDED.rmu_puesto,
    unidad_organica_id     = EXCLUDED.unidad_organica_id,
    escala_ocupacional_id  = EXCLUDED.escala_ocupacional_id,
    nivel_gestion_id       = EXCLUDED.nivel_gestion_id;
  GET DIAGNOSTICS v_puesto_upsert = ROW_COUNT;

  -- 4) ASIGNACIONES: cerrar solo las que ya no están en staging -- SOLO
  -- para puestos origen='EXCEL'. Las manuales nunca se cierran por esta
  -- vía (ver paso 4.5).
  UPDATE core.asignacion_puesto ap
  SET estado    = 'CERRADA',
      fecha_fin = COALESCE(ap.fecha_fin, NOW())
  FROM core.puesto pp
  WHERE pp.id = ap.puesto_id
    AND UPPER(pp.origen) = 'EXCEL'
    AND ap.estado = 'ACTIVA'
    AND NOT EXISTS (
      SELECT 1
      FROM staging.stg_puestos_excel_raw r
      JOIN core.regimen_laboral rl
        ON rl.codigo = NULLIF(BTRIM(r.codigo_regimen_laboral), '')
      JOIN core.puesto p
        ON p.regimen_laboral_id       = rl.id
       AND p.partida_individual       = NULLIF(BTRIM(r.partida_individual), '')
       AND p.codigo_modalidad_laboral = NULLIF(BTRIM(r.codigo_modalidad_laboral), '')
       AND p.denominacion_puesto_id   = (
             SELECT id FROM core.denominacion_puesto
             WHERE codigo_legacy = NULLIF(BTRIM(r.codigo_denominacion_puesto), '')
             LIMIT 1
           )
      JOIN core.servidor s
        ON s.numero_identificacion = NULLIF(BTRIM(r.numero_identificacion), '')
      WHERE UPPER(BTRIM(r.estado_puesto))    = 'OCUPADO'
        AND UPPER(BTRIM(r.estado_servidor)) IN ('ACTIVO', 'NOMBRAMIENTO PROVISIONAL')
        AND p.id = ap.puesto_id
        AND s.id = ap.servidor_id
    );
  GET DIAGNOSTICS v_asig_cerradas = ROW_COUNT;

  -- 4.5) ASIGNACIONES: cerrar la asignación vigente de un servidor (de
  -- CUALQUIER origen, incluida una manual) únicamente cuando ese
  -- servidor va a recibir una asignación real distinta en este mismo
  -- import. Así el distributivo oficial reemplaza limpiamente a una
  -- asignación manual cuando corresponde, y el insert del paso 5 nunca
  -- se salta en silencio por chocar con el índice único de asignación
  -- activa por servidor.
  WITH nuevo AS (
    SELECT DISTINCT ON (s.id)
      s.id AS servidor_id,
      p.id AS puesto_id
    FROM staging.stg_puestos_excel_raw r
    JOIN core.regimen_laboral rl
      ON rl.codigo = NULLIF(BTRIM(r.codigo_regimen_laboral), '')
    JOIN core.puesto p
      ON p.regimen_laboral_id       = rl.id
     AND p.partida_individual       = NULLIF(BTRIM(r.partida_individual), '')
     AND p.codigo_modalidad_laboral = NULLIF(BTRIM(r.codigo_modalidad_laboral), '')
     AND p.denominacion_puesto_id   = (
           SELECT id FROM core.denominacion_puesto
           WHERE codigo_legacy = NULLIF(BTRIM(r.codigo_denominacion_puesto), '')
           LIMIT 1
         )
    JOIN core.servidor s
      ON s.numero_identificacion = NULLIF(BTRIM(r.numero_identificacion), '')
    WHERE UPPER(BTRIM(r.estado_puesto))    = 'OCUPADO'
      AND UPPER(BTRIM(r.estado_servidor)) IN ('ACTIVO', 'NOMBRAMIENTO PROVISIONAL')
    ORDER BY s.id,
      TO_TIMESTAMP(NULLIF(BTRIM(r.fecha_fin), ''), 'DD/MM/YYYY HH24:MI') DESC NULLS LAST,
      TO_TIMESTAMP(NULLIF(BTRIM(r.fecha_inicio), ''), 'DD/MM/YYYY HH24:MI') DESC NULLS LAST
  )
  UPDATE core.asignacion_puesto ap
  SET estado = 'CERRADA', fecha_fin = COALESCE(ap.fecha_fin, NOW())
  FROM nuevo
  WHERE ap.servidor_id = nuevo.servidor_id
    AND ap.estado = 'ACTIVA'
    AND ap.puesto_id <> nuevo.puesto_id;
  GET DIAGNOSTICS v_asig_cerradas_manual = ROW_COUNT;

  -- 5) ASIGNACIONES: insertar solo las nuevas
  INSERT INTO core.asignacion_puesto (puesto_id, servidor_id, fecha_inicio, fecha_fin, estado)
  SELECT DISTINCT ON (p.id)
    p.id,
    s.id,
    TO_TIMESTAMP(NULLIF(BTRIM(r.fecha_inicio), ''), 'DD/MM/YYYY HH24:MI'),
    TO_TIMESTAMP(NULLIF(BTRIM(r.fecha_fin),    ''), 'DD/MM/YYYY HH24:MI'),
    'ACTIVA'
  FROM staging.stg_puestos_excel_raw r
  JOIN core.regimen_laboral rl
    ON rl.codigo = NULLIF(BTRIM(r.codigo_regimen_laboral), '')
  JOIN core.puesto p
    ON p.regimen_laboral_id       = rl.id
   AND p.partida_individual       = NULLIF(BTRIM(r.partida_individual), '')
   AND p.codigo_modalidad_laboral = NULLIF(BTRIM(r.codigo_modalidad_laboral), '')
   AND p.denominacion_puesto_id   = (
         SELECT id FROM core.denominacion_puesto
         WHERE codigo_legacy = NULLIF(BTRIM(r.codigo_denominacion_puesto), '')
         LIMIT 1
       )
  JOIN core.servidor s
    ON s.numero_identificacion = NULLIF(BTRIM(r.numero_identificacion), '')
  WHERE UPPER(BTRIM(r.estado_puesto))    = 'OCUPADO'
    AND UPPER(BTRIM(r.estado_servidor)) IN ('ACTIVO', 'NOMBRAMIENTO PROVISIONAL')
  ORDER BY
    p.id,
    TO_TIMESTAMP(NULLIF(BTRIM(r.fecha_fin),    ''), 'DD/MM/YYYY HH24:MI') DESC NULLS LAST,
    TO_TIMESTAMP(NULLIF(BTRIM(r.fecha_inicio), ''), 'DD/MM/YYYY HH24:MI') DESC NULLS LAST
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_asig_creadas = ROW_COUNT;

  RETURN jsonb_build_object(
    'ok', true,
    'unidad_organica_upsert',       v_unidad_upsert,
    'denominacion_puesto_upsert',   v_denom_upsert,
    'escala_ocupacional_upsert',    v_escala_upsert,
    'regimen_laboral_upsert',       v_regimen_upsert,
    'servidor_upsert',              v_servidor_upsert,
    'puesto_upsert',                v_puesto_upsert,
    'asignaciones_cerradas',        v_asig_cerradas,
    'asignaciones_cerradas_manual', v_asig_cerradas_manual,
    'asignaciones_creadas',         v_asig_creadas,
    'ocupados_aptos_en_staging',    v_ocupados_aptos
  );
END;
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: accion_correlativo_anual; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.accion_correlativo_anual (
    anio integer NOT NULL,
    last_value integer DEFAULT 0 NOT NULL
);


--
-- Name: accion_firma; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.accion_firma (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    accion_id uuid NOT NULL,
    rol_firma text NOT NULL,
    orden integer NOT NULL,
    cargo_id uuid,
    firmante_id uuid,
    estado text DEFAULT 'PENDIENTE'::text NOT NULL,
    firmado_en timestamp with time zone,
    observacion text,
    servidor_id uuid,
    CONSTRAINT ck_estado_firma CHECK ((estado = ANY (ARRAY['PENDIENTE'::text, 'FIRMADO'::text, 'RECHAZADO'::text]))),
    CONSTRAINT ck_firma_actor CHECK ((((cargo_id IS NOT NULL) AND (servidor_id IS NULL)) OR ((cargo_id IS NULL) AND (servidor_id IS NOT NULL)))),
    CONSTRAINT ck_orden_pos2 CHECK ((orden > 0)),
    CONSTRAINT ck_rol_firma_inst CHECK ((rol_firma = ANY (ARRAY['ELABORA'::text, 'REVISA'::text, 'REGISTRA_CONTROLA'::text, 'APRUEBA_TH'::text, 'APRUEBA_AUTORIDAD'::text, 'RECIBIDO'::text])))
);


--
-- Name: accion_personal; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.accion_personal (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tipo_accion_id uuid NOT NULL,
    servidor_id uuid NOT NULL,
    puesto_id uuid NOT NULL,
    fecha_elaboracion date DEFAULT CURRENT_DATE NOT NULL,
    motivo text,
    estado text DEFAULT 'BORRADOR'::text NOT NULL,
    rige_desde date,
    rige_hasta date,
    tipo_accion_otro_detalle text,
    numero_elaboracion bigint,
    presento_declaracion_jurada boolean,
    codigo_elaboracion text,
    proceso_institucional_id uuid,
    nivel_gestion_id uuid,
    motivo_insubsistente text,
    archivo_elabora text,
    archivo_registra text,
    archivo_revisa text,
    archivo_aprueba_th text,
    archivo_aprueba_autoridad text,
    archivo_recibido text,
    CONSTRAINT accion_personal_estado_check CHECK ((estado = ANY (ARRAY['BORRADOR'::text, 'EN_FIRMA'::text, 'APROBADO'::text, 'INSUBSISTENTE'::text])))
);


--
-- Name: accion_personal_anexo; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.accion_personal_anexo (
    id bigint NOT NULL,
    accion_personal_id uuid NOT NULL,
    nombre_original text NOT NULL,
    nombre_archivo text NOT NULL,
    mime_type text NOT NULL,
    tamano_bytes bigint NOT NULL,
    ruta_relativa text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by uuid
);


--
-- Name: accion_personal_anexo_id_seq; Type: SEQUENCE; Schema: core; Owner: -
--

CREATE SEQUENCE core.accion_personal_anexo_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: accion_personal_anexo_id_seq; Type: SEQUENCE OWNED BY; Schema: core; Owner: -
--

ALTER SEQUENCE core.accion_personal_anexo_id_seq OWNED BY core.accion_personal_anexo.id;


--
-- Name: accion_personal_num_elaboracion_seq; Type: SEQUENCE; Schema: core; Owner: -
--

CREATE SEQUENCE core.accion_personal_num_elaboracion_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: accion_situacion_propuesta; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.accion_situacion_propuesta (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    accion_id uuid NOT NULL,
    unidad_organica_id uuid,
    denominacion_puesto_id uuid,
    escala_ocupacional_id uuid,
    lugar_trabajo text,
    grado text,
    rmu_puesto numeric(12,2),
    partida_individual text,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone DEFAULT now() NOT NULL,
    proceso_institucional_id uuid,
    nivel_gestion_id uuid
);


--
-- Name: asignacion_puesto; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.asignacion_puesto (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    puesto_id uuid NOT NULL,
    servidor_id uuid NOT NULL,
    fecha_inicio date,
    fecha_fin date,
    estado text DEFAULT 'ACTIVA'::text NOT NULL,
    CONSTRAINT ck_estado_asignacion CHECK ((estado = ANY (ARRAY['ACTIVA'::text, 'CERRADA'::text])))
);


--
-- Name: auditoria; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.auditoria (
    id bigint NOT NULL,
    accion text NOT NULL,
    firmante_id uuid NOT NULL,
    servidor_afectado_id uuid,
    recurso_tipo text,
    recurso_id text,
    detalle jsonb,
    descripcion text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ck_auditoria_accion CHECK ((accion = ANY (ARRAY['SALDO_ASIGNADO'::text, 'SALDO_CORREGIDO'::text, 'VACACION_APROBADA_JEFE'::text, 'VACACION_APROBADA_SUPERIOR'::text, 'VACACION_APROBADA_UATH'::text, 'VACACION_NEGADA'::text, 'PERMISO_APROBADO'::text, 'PERMISO_RECHAZADO'::text])))
);


--
-- Name: auditoria_id_seq; Type: SEQUENCE; Schema: core; Owner: -
--

CREATE SEQUENCE core.auditoria_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: auditoria_id_seq; Type: SEQUENCE OWNED BY; Schema: core; Owner: -
--

ALTER SEQUENCE core.auditoria_id_seq OWNED BY core.auditoria.id;


--
-- Name: biometrico_comando; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.biometrico_comando (
    id bigint NOT NULL,
    dispositivo_id uuid NOT NULL,
    pin text NOT NULL,
    comando text NOT NULL,
    motivo text,
    estado text DEFAULT 'PENDIENTE'::text NOT NULL,
    creado_en timestamp with time zone DEFAULT now() NOT NULL,
    enviado_en timestamp with time zone,
    confirmado_en timestamp with time zone,
    respuesta_cruda text,
    CONSTRAINT ck_biometrico_comando_estado CHECK ((estado = ANY (ARRAY['PENDIENTE'::text, 'ENVIADO'::text, 'CONFIRMADO'::text, 'ERROR'::text])))
);


--
-- Name: biometrico_comando_id_seq; Type: SEQUENCE; Schema: core; Owner: -
--

CREATE SEQUENCE core.biometrico_comando_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: biometrico_comando_id_seq; Type: SEQUENCE OWNED BY; Schema: core; Owner: -
--

ALTER SEQUENCE core.biometrico_comando_id_seq OWNED BY core.biometrico_comando.id;


--
-- Name: biometrico_dispositivo; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.biometrico_dispositivo (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    numero_serie text NOT NULL,
    nombre text,
    ubicacion text,
    unidad_organica_id uuid,
    modelo text,
    firmware text,
    ip_ultima text,
    ultima_conexion timestamp with time zone,
    autorizado boolean DEFAULT false NOT NULL,
    activo boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: biometrico_horario_config; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.biometrico_horario_config (
    id smallint DEFAULT 1 NOT NULL,
    hora_entrada time without time zone DEFAULT '08:00:00'::time without time zone NOT NULL,
    hora_salida time without time zone DEFAULT '16:30:00'::time without time zone NOT NULL,
    tolerancia_min integer DEFAULT 10 NOT NULL,
    margen_duplicado_min integer DEFAULT 2 NOT NULL,
    dias_laborables integer[] DEFAULT '{1,2,3,4,5}'::integer[] NOT NULL,
    regimen_laboral_id uuid,
    updated_by uuid,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    almuerzo_min integer DEFAULT 30 NOT NULL,
    almuerzo_max_min integer DEFAULT 90 NOT NULL,
    almuerzo_desde time without time zone DEFAULT '11:00:00'::time without time zone NOT NULL,
    almuerzo_hasta time without time zone DEFAULT '15:00:00'::time without time zone NOT NULL,
    CONSTRAINT ck_biometrico_horario_almuerzo CHECK (((almuerzo_hasta > almuerzo_desde) AND (almuerzo_min >= 0) AND (almuerzo_max_min > 0))),
    CONSTRAINT ck_biometrico_horario_minutos CHECK (((tolerancia_min >= 0) AND (margen_duplicado_min >= 0))),
    CONSTRAINT ck_biometrico_horario_orden CHECK ((hora_salida > hora_entrada)),
    CONSTRAINT ck_biometrico_horario_unica_fila CHECK ((id = 1))
);


--
-- Name: biometrico_marcacion; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.biometrico_marcacion (
    id bigint NOT NULL,
    dispositivo_id uuid NOT NULL,
    pin text NOT NULL,
    fecha_hora timestamp without time zone NOT NULL,
    estado_crudo integer,
    verificacion integer,
    codigo_trabajo text,
    linea_cruda text,
    recibido_en timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: biometrico_marcacion_id_seq; Type: SEQUENCE; Schema: core; Owner: -
--

CREATE SEQUENCE core.biometrico_marcacion_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: biometrico_marcacion_id_seq; Type: SEQUENCE OWNED BY; Schema: core; Owner: -
--

ALTER SEQUENCE core.biometrico_marcacion_id_seq OWNED BY core.biometrico_marcacion.id;


--
-- Name: biometrico_usuario; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.biometrico_usuario (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    dispositivo_id uuid NOT NULL,
    pin text NOT NULL,
    nombre_en_dispositivo text,
    servidor_id uuid,
    mapeo_origen text,
    mapeado_por uuid,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ck_biometrico_mapeo_origen CHECK (((mapeo_origen IS NULL) OR (mapeo_origen = ANY (ARRAY['AUTO_CEDULA'::text, 'MANUAL'::text]))))
);


--
-- Name: cargo; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.cargo (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    nombre text NOT NULL,
    activo boolean DEFAULT true NOT NULL
);


--
-- Name: configuracion_notificaciones; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.configuracion_notificaciones (
    id integer DEFAULT 1 NOT NULL,
    email_notificacion_permisos text,
    email_notificacion_vacaciones text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT configuracion_notificaciones_id_check CHECK ((id = 1))
);


--
-- Name: cronograma_vacaciones_bloque; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.cronograma_vacaciones_bloque (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    servidor_id uuid NOT NULL,
    anio integer NOT NULL,
    fecha_desde date NOT NULL,
    fecha_hasta date NOT NULL,
    dias integer NOT NULL,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT cronograma_dias_positivos CHECK ((dias > 0)),
    CONSTRAINT cronograma_fechas_validas CHECK ((fecha_hasta >= fecha_desde))
);


--
-- Name: denominacion_puesto; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.denominacion_puesto (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    codigo_legacy text NOT NULL,
    nombre text NOT NULL,
    origen text DEFAULT 'excel'::text NOT NULL
);


--
-- Name: escala_ocupacional; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.escala_ocupacional (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    codigo text NOT NULL,
    nombre text NOT NULL,
    origen text DEFAULT 'excel'::text NOT NULL
);


--
-- Name: firmante; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.firmante (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    nombre text NOT NULL,
    activo boolean DEFAULT true NOT NULL,
    numero_identificacion text,
    cargo_id uuid,
    password_hash text,
    email text,
    p12_path text,
    p12_activo boolean DEFAULT false,
    debe_cambiar_password boolean DEFAULT true NOT NULL
);


--
-- Name: nivel_gestion; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.nivel_gestion (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    codigo character varying(20),
    nombre character varying(200) NOT NULL,
    activo boolean DEFAULT true NOT NULL,
    origen character varying(50) DEFAULT 'manual'::character varying NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: notificacion_firma; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.notificacion_firma (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    cargo_id uuid NOT NULL,
    accion_id uuid NOT NULL,
    rol_firma text NOT NULL,
    orden integer NOT NULL,
    leida boolean DEFAULT false NOT NULL,
    creada_en timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: notificacion_permiso; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.notificacion_permiso (
    id integer NOT NULL,
    solicitud_id integer,
    firmante_id uuid,
    servidor_id uuid,
    tipo text NOT NULL,
    leida boolean DEFAULT false NOT NULL,
    creada_en timestamp with time zone DEFAULT now() NOT NULL,
    vacacion_solicitud_id integer,
    cronograma_bloque_id uuid,
    CONSTRAINT chk_notif_destinatario CHECK ((((firmante_id IS NOT NULL) AND (servidor_id IS NULL)) OR ((firmante_id IS NULL) AND (servidor_id IS NOT NULL))))
);


--
-- Name: notificacion_permiso_id_seq; Type: SEQUENCE; Schema: core; Owner: -
--

CREATE SEQUENCE core.notificacion_permiso_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: notificacion_permiso_id_seq; Type: SEQUENCE OWNED BY; Schema: core; Owner: -
--

ALTER SEQUENCE core.notificacion_permiso_id_seq OWNED BY core.notificacion_permiso.id;


--
-- Name: notificacion_recibido_servidor; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.notificacion_recibido_servidor (
    id integer NOT NULL,
    servidor_id uuid NOT NULL,
    accion_id uuid NOT NULL,
    leida boolean DEFAULT false NOT NULL,
    creada_en timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: notificacion_recibido_servidor_id_seq; Type: SEQUENCE; Schema: core; Owner: -
--

CREATE SEQUENCE core.notificacion_recibido_servidor_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: notificacion_recibido_servidor_id_seq; Type: SEQUENCE OWNED BY; Schema: core; Owner: -
--

ALTER SEQUENCE core.notificacion_recibido_servidor_id_seq OWNED BY core.notificacion_recibido_servidor.id;


--
-- Name: onboarding_visto; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.onboarding_visto (
    id integer NOT NULL,
    tipo_usuario text NOT NULL,
    usuario_id uuid NOT NULL,
    modulo text NOT NULL,
    version integer NOT NULL,
    visto_en timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT onboarding_visto_tipo_usuario_check CHECK ((tipo_usuario = ANY (ARRAY['FIRMANTE'::text, 'SERVIDOR'::text])))
);


--
-- Name: onboarding_visto_id_seq; Type: SEQUENCE; Schema: core; Owner: -
--

CREATE SEQUENCE core.onboarding_visto_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: onboarding_visto_id_seq; Type: SEQUENCE OWNED BY; Schema: core; Owner: -
--

ALTER SEQUENCE core.onboarding_visto_id_seq OWNED BY core.onboarding_visto.id;


--
-- Name: permiso_movimiento; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.permiso_movimiento (
    id integer NOT NULL,
    servidor_id uuid NOT NULL,
    solicitud_id integer,
    horas numeric(5,2) NOT NULL,
    tipo text NOT NULL,
    descripcion text,
    creado_por uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT chk_movimiento_tipo CHECK ((tipo = ANY (ARRAY['DESCUENTO'::text, 'AJUSTE'::text, 'INICIALIZACION'::text])))
);


--
-- Name: permiso_movimiento_id_seq; Type: SEQUENCE; Schema: core; Owner: -
--

CREATE SEQUENCE core.permiso_movimiento_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: permiso_movimiento_id_seq; Type: SEQUENCE OWNED BY; Schema: core; Owner: -
--

ALTER SEQUENCE core.permiso_movimiento_id_seq OWNED BY core.permiso_movimiento.id;


--
-- Name: permiso_solicitud; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.permiso_solicitud (
    id integer NOT NULL,
    servidor_id uuid NOT NULL,
    permiso_tipo_id integer NOT NULL,
    unidad_organica_id uuid NOT NULL,
    fecha date NOT NULL,
    hora_salida time without time zone NOT NULL,
    hora_regreso time without time zone NOT NULL,
    horas_solicitadas numeric(5,2) NOT NULL,
    motivo text,
    estado text DEFAULT 'PENDIENTE'::text NOT NULL,
    jefe_firmante_id uuid,
    observacion_jefe text,
    fecha_respuesta timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    archivo_evidencia text,
    CONSTRAINT chk_permiso_estado CHECK ((estado = ANY (ARRAY['PENDIENTE'::text, 'APROBADO'::text, 'RECHAZADO'::text, 'CANCELADO'::text])))
);


--
-- Name: permiso_solicitud_id_seq; Type: SEQUENCE; Schema: core; Owner: -
--

CREATE SEQUENCE core.permiso_solicitud_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: permiso_solicitud_id_seq; Type: SEQUENCE OWNED BY; Schema: core; Owner: -
--

ALTER SEQUENCE core.permiso_solicitud_id_seq OWNED BY core.permiso_solicitud.id;


--
-- Name: permiso_tipo; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.permiso_tipo (
    id integer NOT NULL,
    nombre text NOT NULL,
    activo boolean DEFAULT true NOT NULL
);


--
-- Name: permiso_tipo_id_seq; Type: SEQUENCE; Schema: core; Owner: -
--

CREATE SEQUENCE core.permiso_tipo_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: permiso_tipo_id_seq; Type: SEQUENCE OWNED BY; Schema: core; Owner: -
--

ALTER SEQUENCE core.permiso_tipo_id_seq OWNED BY core.permiso_tipo.id;


--
-- Name: proceso_institucional; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.proceso_institucional (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    codigo character varying(20),
    nombre character varying(200) NOT NULL,
    activo boolean DEFAULT true NOT NULL,
    origen character varying(50) DEFAULT 'manual'::character varying NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: puesto; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.puesto (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    regimen_laboral_id uuid NOT NULL,
    partida_individual text NOT NULL,
    estado_puesto text,
    grado text,
    rmu_puesto numeric,
    unidad_organica_id uuid NOT NULL,
    denominacion_puesto_id uuid NOT NULL,
    origen text DEFAULT 'excel'::text NOT NULL,
    escala_ocupacional_id uuid,
    nivel_gestion_id uuid,
    modalidad_laboral text,
    codigo_modalidad_laboral text
);


--
-- Name: regimen_laboral; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.regimen_laboral (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    codigo text NOT NULL,
    nombre text NOT NULL,
    origen text DEFAULT 'excel'::text NOT NULL
);


--
-- Name: saldo_permiso; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.saldo_permiso (
    id integer NOT NULL,
    servidor_id uuid NOT NULL,
    horas_totales numeric(6,2) DEFAULT 120 NOT NULL,
    horas_usadas numeric(6,2) DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    fecha_ingreso date
);


--
-- Name: saldo_permiso_id_seq; Type: SEQUENCE; Schema: core; Owner: -
--

CREATE SEQUENCE core.saldo_permiso_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: saldo_permiso_id_seq; Type: SEQUENCE OWNED BY; Schema: core; Owner: -
--

ALTER SEQUENCE core.saldo_permiso_id_seq OWNED BY core.saldo_permiso.id;


--
-- Name: seq_accion_numero_elaboracion; Type: SEQUENCE; Schema: core; Owner: -
--

CREATE SEQUENCE core.seq_accion_numero_elaboracion
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: seq_accion_otro; Type: SEQUENCE; Schema: core; Owner: -
--

CREATE SEQUENCE core.seq_accion_otro
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: seq_accion_vacaciones; Type: SEQUENCE; Schema: core; Owner: -
--

CREATE SEQUENCE core.seq_accion_vacaciones
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: servidor; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.servidor (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tipo_identificacion text DEFAULT 'Cedula'::text NOT NULL,
    numero_identificacion text,
    nombres text NOT NULL,
    estado_servidor text,
    origen text DEFAULT 'excel'::text,
    provincia text,
    canton text,
    codigo_canton text,
    email text,
    fecha_ingreso date,
    p12_path text,
    p12_activo boolean DEFAULT false NOT NULL,
    dias_vacacion_anual integer,
    activo boolean DEFAULT true NOT NULL
);


--
-- Name: tipo_accion; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.tipo_accion (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    nombre text NOT NULL,
    activo boolean DEFAULT true NOT NULL,
    requiere_propuesta boolean DEFAULT false NOT NULL
);


--
-- Name: tipo_accion_firma; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.tipo_accion_firma (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tipo_accion_id uuid NOT NULL,
    rol_firma text NOT NULL,
    orden integer NOT NULL,
    cargo_id uuid NOT NULL,
    requerido boolean DEFAULT true NOT NULL,
    activo boolean DEFAULT true NOT NULL,
    CONSTRAINT ck_orden_pos CHECK ((orden > 0)),
    CONSTRAINT ck_rol_firma CHECK ((rol_firma = ANY (ARRAY['ELABORA'::text, 'REVISA'::text, 'REGISTRA_CONTROLA'::text, 'APRUEBA_TH'::text, 'APRUEBA_AUTORIDAD'::text])))
);


--
-- Name: unidad_duplicado_descartado; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.unidad_duplicado_descartado (
    id integer NOT NULL,
    unidad_manual_id uuid NOT NULL,
    unidad_excel_id uuid NOT NULL,
    descartado_por uuid,
    descartado_en timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: unidad_duplicado_descartado_id_seq; Type: SEQUENCE; Schema: core; Owner: -
--

CREATE SEQUENCE core.unidad_duplicado_descartado_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: unidad_duplicado_descartado_id_seq; Type: SEQUENCE OWNED BY; Schema: core; Owner: -
--

ALTER SEQUENCE core.unidad_duplicado_descartado_id_seq OWNED BY core.unidad_duplicado_descartado.id;


--
-- Name: unidad_organica; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.unidad_organica (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    codigo_legacy text NOT NULL,
    nombre text,
    origen text DEFAULT 'excel'::text NOT NULL,
    jefe_id uuid,
    jefe_superior_id uuid,
    unidad_padre_id uuid,
    activo boolean DEFAULT true NOT NULL,
    omitir_jefe_superior boolean DEFAULT false NOT NULL,
    CONSTRAINT ck_unidad_padre_no_self CHECK (((unidad_padre_id IS NULL) OR (unidad_padre_id <> id)))
);


--
-- Name: usuario_servidor; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.usuario_servidor (
    id integer NOT NULL,
    servidor_id uuid NOT NULL,
    password_hash text NOT NULL,
    activo boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    debe_cambiar_password boolean DEFAULT true NOT NULL
);


--
-- Name: usuario_servidor_id_seq; Type: SEQUENCE; Schema: core; Owner: -
--

CREATE SEQUENCE core.usuario_servidor_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: usuario_servidor_id_seq; Type: SEQUENCE OWNED BY; Schema: core; Owner: -
--

ALTER SEQUENCE core.usuario_servidor_id_seq OWNED BY core.usuario_servidor.id;


--
-- Name: vacacion_solicitud; Type: TABLE; Schema: core; Owner: -
--

CREATE TABLE core.vacacion_solicitud (
    id integer NOT NULL,
    servidor_id uuid NOT NULL,
    tipo text NOT NULL,
    fecha_solicitud date DEFAULT CURRENT_DATE NOT NULL,
    fecha_inicio date NOT NULL,
    fecha_fin date NOT NULL,
    dias_solicitados numeric(5,2) NOT NULL,
    estado text DEFAULT 'PENDIENTE_JEFE'::text NOT NULL,
    jefe_firmante_id uuid,
    gerente_id uuid,
    uath_id uuid,
    observacion_jefe text,
    observacion_gerente text,
    observacion_uath text,
    fecha_respuesta_jefe timestamp with time zone,
    fecha_respuesta_gerente timestamp with time zone,
    fecha_respuesta_uath timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    telefono_domicilio text,
    telefono_movil text,
    archivo_jefe text,
    archivo_superior text,
    archivo_uath text,
    archivo_solicitante text,
    CONSTRAINT chk_vacacion_estado CHECK ((estado = ANY (ARRAY['PENDIENTE_JEFE'::text, 'PENDIENTE_GERENTE'::text, 'PENDIENTE_UATH'::text, 'APROBADO'::text, 'NEGADO'::text]))),
    CONSTRAINT chk_vacacion_tipo CHECK ((tipo = ANY (ARRAY['VACACION_PROGRAMADA'::text, 'PERMISO_CON_CARGO'::text])))
);


--
-- Name: vacacion_solicitud_id_seq; Type: SEQUENCE; Schema: core; Owner: -
--

CREATE SEQUENCE core.vacacion_solicitud_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: vacacion_solicitud_id_seq; Type: SEQUENCE OWNED BY; Schema: core; Owner: -
--

ALTER SEQUENCE core.vacacion_solicitud_id_seq OWNED BY core.vacacion_solicitud.id;


--
-- Name: stg_puestos_excel_raw; Type: TABLE; Schema: staging; Owner: -
--

CREATE TABLE staging.stg_puestos_excel_raw (
    nro text,
    codigo_regimen_laboral text,
    regimen_laboral text,
    codigo_nivel_ocupacional text,
    nivel_ocupacional text,
    fecha_inicio text,
    fecha_fin text,
    codigo_modalidad_laboral text,
    modalidad_laboral text,
    partida_individual text,
    estado_puesto text,
    grado text,
    rmu_escala text,
    rmu_puesto text,
    rmu_sobrevalorado text,
    codigo_escala_ocupacional text,
    escala_ocupacional text,
    ruc_patronal text,
    codigo_sucursal text,
    tipo_identificacion text,
    numero_identificacion text,
    nombres text,
    provincia text,
    canton text,
    codigo_canton text,
    codigo_denominacion_puesto text,
    denominacion_puesto text,
    codigo_puesto_adicional text,
    puesto_adicional text,
    codigo_unidad_organica text,
    unidad_organica text,
    aporte_individual text,
    aporte_patronal text,
    codigo_enlace_presupuestario text,
    estructura_programatica text,
    comision_servicios text,
    estado_servidor text,
    fondos_reserva text,
    acumulacion_decimo_tercero text,
    acumulacion_decimo_cuarto text
);


--
-- Name: accion_personal_anexo id; Type: DEFAULT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_personal_anexo ALTER COLUMN id SET DEFAULT nextval('core.accion_personal_anexo_id_seq'::regclass);


--
-- Name: auditoria id; Type: DEFAULT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.auditoria ALTER COLUMN id SET DEFAULT nextval('core.auditoria_id_seq'::regclass);


--
-- Name: biometrico_comando id; Type: DEFAULT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.biometrico_comando ALTER COLUMN id SET DEFAULT nextval('core.biometrico_comando_id_seq'::regclass);


--
-- Name: biometrico_marcacion id; Type: DEFAULT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.biometrico_marcacion ALTER COLUMN id SET DEFAULT nextval('core.biometrico_marcacion_id_seq'::regclass);


--
-- Name: notificacion_permiso id; Type: DEFAULT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.notificacion_permiso ALTER COLUMN id SET DEFAULT nextval('core.notificacion_permiso_id_seq'::regclass);


--
-- Name: notificacion_recibido_servidor id; Type: DEFAULT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.notificacion_recibido_servidor ALTER COLUMN id SET DEFAULT nextval('core.notificacion_recibido_servidor_id_seq'::regclass);


--
-- Name: onboarding_visto id; Type: DEFAULT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.onboarding_visto ALTER COLUMN id SET DEFAULT nextval('core.onboarding_visto_id_seq'::regclass);


--
-- Name: permiso_movimiento id; Type: DEFAULT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.permiso_movimiento ALTER COLUMN id SET DEFAULT nextval('core.permiso_movimiento_id_seq'::regclass);


--
-- Name: permiso_solicitud id; Type: DEFAULT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.permiso_solicitud ALTER COLUMN id SET DEFAULT nextval('core.permiso_solicitud_id_seq'::regclass);


--
-- Name: permiso_tipo id; Type: DEFAULT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.permiso_tipo ALTER COLUMN id SET DEFAULT nextval('core.permiso_tipo_id_seq'::regclass);


--
-- Name: saldo_permiso id; Type: DEFAULT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.saldo_permiso ALTER COLUMN id SET DEFAULT nextval('core.saldo_permiso_id_seq'::regclass);


--
-- Name: unidad_duplicado_descartado id; Type: DEFAULT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.unidad_duplicado_descartado ALTER COLUMN id SET DEFAULT nextval('core.unidad_duplicado_descartado_id_seq'::regclass);


--
-- Name: usuario_servidor id; Type: DEFAULT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.usuario_servidor ALTER COLUMN id SET DEFAULT nextval('core.usuario_servidor_id_seq'::regclass);


--
-- Name: vacacion_solicitud id; Type: DEFAULT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.vacacion_solicitud ALTER COLUMN id SET DEFAULT nextval('core.vacacion_solicitud_id_seq'::regclass);


--
-- Name: accion_correlativo_anual accion_correlativo_anual_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_correlativo_anual
    ADD CONSTRAINT accion_correlativo_anual_pkey PRIMARY KEY (anio);


--
-- Name: accion_firma accion_firma_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_firma
    ADD CONSTRAINT accion_firma_pkey PRIMARY KEY (id);


--
-- Name: accion_personal_anexo accion_personal_anexo_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_personal_anexo
    ADD CONSTRAINT accion_personal_anexo_pkey PRIMARY KEY (id);


--
-- Name: accion_personal accion_personal_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_personal
    ADD CONSTRAINT accion_personal_pkey PRIMARY KEY (id);


--
-- Name: accion_situacion_propuesta accion_situacion_propuesta_accion_id_key; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_situacion_propuesta
    ADD CONSTRAINT accion_situacion_propuesta_accion_id_key UNIQUE (accion_id);


--
-- Name: accion_situacion_propuesta accion_situacion_propuesta_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_situacion_propuesta
    ADD CONSTRAINT accion_situacion_propuesta_pkey PRIMARY KEY (id);


--
-- Name: asignacion_puesto asignacion_puesto_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.asignacion_puesto
    ADD CONSTRAINT asignacion_puesto_pkey PRIMARY KEY (id);


--
-- Name: auditoria auditoria_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.auditoria
    ADD CONSTRAINT auditoria_pkey PRIMARY KEY (id);


--
-- Name: biometrico_comando biometrico_comando_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.biometrico_comando
    ADD CONSTRAINT biometrico_comando_pkey PRIMARY KEY (id);


--
-- Name: biometrico_dispositivo biometrico_dispositivo_numero_serie_key; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.biometrico_dispositivo
    ADD CONSTRAINT biometrico_dispositivo_numero_serie_key UNIQUE (numero_serie);


--
-- Name: biometrico_dispositivo biometrico_dispositivo_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.biometrico_dispositivo
    ADD CONSTRAINT biometrico_dispositivo_pkey PRIMARY KEY (id);


--
-- Name: biometrico_horario_config biometrico_horario_config_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.biometrico_horario_config
    ADD CONSTRAINT biometrico_horario_config_pkey PRIMARY KEY (id);


--
-- Name: biometrico_marcacion biometrico_marcacion_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.biometrico_marcacion
    ADD CONSTRAINT biometrico_marcacion_pkey PRIMARY KEY (id);


--
-- Name: biometrico_marcacion biometrico_marcacion_unica; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.biometrico_marcacion
    ADD CONSTRAINT biometrico_marcacion_unica UNIQUE (dispositivo_id, pin, fecha_hora);


--
-- Name: biometrico_usuario biometrico_usuario_pin_unico; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.biometrico_usuario
    ADD CONSTRAINT biometrico_usuario_pin_unico UNIQUE (dispositivo_id, pin);


--
-- Name: biometrico_usuario biometrico_usuario_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.biometrico_usuario
    ADD CONSTRAINT biometrico_usuario_pkey PRIMARY KEY (id);


--
-- Name: cargo cargo_nombre_key; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.cargo
    ADD CONSTRAINT cargo_nombre_key UNIQUE (nombre);


--
-- Name: cargo cargo_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.cargo
    ADD CONSTRAINT cargo_pkey PRIMARY KEY (id);


--
-- Name: configuracion_notificaciones configuracion_notificaciones_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.configuracion_notificaciones
    ADD CONSTRAINT configuracion_notificaciones_pkey PRIMARY KEY (id);


--
-- Name: cronograma_vacaciones_bloque cronograma_vacaciones_bloque_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.cronograma_vacaciones_bloque
    ADD CONSTRAINT cronograma_vacaciones_bloque_pkey PRIMARY KEY (id);


--
-- Name: denominacion_puesto denominacion_puesto_codigo_legacy_key; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.denominacion_puesto
    ADD CONSTRAINT denominacion_puesto_codigo_legacy_key UNIQUE (codigo_legacy);


--
-- Name: denominacion_puesto denominacion_puesto_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.denominacion_puesto
    ADD CONSTRAINT denominacion_puesto_pkey PRIMARY KEY (id);


--
-- Name: escala_ocupacional escala_ocupacional_codigo_key; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.escala_ocupacional
    ADD CONSTRAINT escala_ocupacional_codigo_key UNIQUE (codigo);


--
-- Name: escala_ocupacional escala_ocupacional_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.escala_ocupacional
    ADD CONSTRAINT escala_ocupacional_pkey PRIMARY KEY (id);


--
-- Name: firmante firmante_nombre_key; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.firmante
    ADD CONSTRAINT firmante_nombre_key UNIQUE (nombre);


--
-- Name: firmante firmante_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.firmante
    ADD CONSTRAINT firmante_pkey PRIMARY KEY (id);


--
-- Name: nivel_gestion nivel_gestion_codigo_key; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.nivel_gestion
    ADD CONSTRAINT nivel_gestion_codigo_key UNIQUE (codigo);


--
-- Name: nivel_gestion nivel_gestion_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.nivel_gestion
    ADD CONSTRAINT nivel_gestion_pkey PRIMARY KEY (id);


--
-- Name: notificacion_firma notificacion_firma_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.notificacion_firma
    ADD CONSTRAINT notificacion_firma_pkey PRIMARY KEY (id);


--
-- Name: notificacion_permiso notificacion_permiso_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.notificacion_permiso
    ADD CONSTRAINT notificacion_permiso_pkey PRIMARY KEY (id);


--
-- Name: notificacion_recibido_servidor notificacion_recibido_servidor_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.notificacion_recibido_servidor
    ADD CONSTRAINT notificacion_recibido_servidor_pkey PRIMARY KEY (id);


--
-- Name: onboarding_visto onboarding_visto_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.onboarding_visto
    ADD CONSTRAINT onboarding_visto_pkey PRIMARY KEY (id);


--
-- Name: onboarding_visto onboarding_visto_tipo_usuario_usuario_id_modulo_key; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.onboarding_visto
    ADD CONSTRAINT onboarding_visto_tipo_usuario_usuario_id_modulo_key UNIQUE (tipo_usuario, usuario_id, modulo);


--
-- Name: permiso_movimiento permiso_movimiento_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.permiso_movimiento
    ADD CONSTRAINT permiso_movimiento_pkey PRIMARY KEY (id);


--
-- Name: permiso_solicitud permiso_solicitud_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.permiso_solicitud
    ADD CONSTRAINT permiso_solicitud_pkey PRIMARY KEY (id);


--
-- Name: permiso_tipo permiso_tipo_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.permiso_tipo
    ADD CONSTRAINT permiso_tipo_pkey PRIMARY KEY (id);


--
-- Name: proceso_institucional proceso_institucional_codigo_key; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.proceso_institucional
    ADD CONSTRAINT proceso_institucional_codigo_key UNIQUE (codigo);


--
-- Name: proceso_institucional proceso_institucional_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.proceso_institucional
    ADD CONSTRAINT proceso_institucional_pkey PRIMARY KEY (id);


--
-- Name: puesto puesto_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.puesto
    ADD CONSTRAINT puesto_pkey PRIMARY KEY (id);


--
-- Name: regimen_laboral regimen_laboral_codigo_key; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.regimen_laboral
    ADD CONSTRAINT regimen_laboral_codigo_key UNIQUE (codigo);


--
-- Name: regimen_laboral regimen_laboral_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.regimen_laboral
    ADD CONSTRAINT regimen_laboral_pkey PRIMARY KEY (id);


--
-- Name: saldo_permiso saldo_permiso_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.saldo_permiso
    ADD CONSTRAINT saldo_permiso_pkey PRIMARY KEY (id);


--
-- Name: servidor servidor_numero_identificacion_key; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.servidor
    ADD CONSTRAINT servidor_numero_identificacion_key UNIQUE (numero_identificacion);


--
-- Name: servidor servidor_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.servidor
    ADD CONSTRAINT servidor_pkey PRIMARY KEY (id);


--
-- Name: tipo_accion_firma tipo_accion_firma_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.tipo_accion_firma
    ADD CONSTRAINT tipo_accion_firma_pkey PRIMARY KEY (id);


--
-- Name: tipo_accion tipo_accion_nombre_key; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.tipo_accion
    ADD CONSTRAINT tipo_accion_nombre_key UNIQUE (nombre);


--
-- Name: tipo_accion tipo_accion_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.tipo_accion
    ADD CONSTRAINT tipo_accion_pkey PRIMARY KEY (id);


--
-- Name: unidad_duplicado_descartado unidad_duplicado_descartado_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.unidad_duplicado_descartado
    ADD CONSTRAINT unidad_duplicado_descartado_pkey PRIMARY KEY (id);


--
-- Name: unidad_duplicado_descartado unidad_duplicado_descartado_unidad_manual_id_unidad_excel_i_key; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.unidad_duplicado_descartado
    ADD CONSTRAINT unidad_duplicado_descartado_unidad_manual_id_unidad_excel_i_key UNIQUE (unidad_manual_id, unidad_excel_id);


--
-- Name: unidad_organica unidad_organica_codigo_legacy_key; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.unidad_organica
    ADD CONSTRAINT unidad_organica_codigo_legacy_key UNIQUE (codigo_legacy);


--
-- Name: unidad_organica unidad_organica_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.unidad_organica
    ADD CONSTRAINT unidad_organica_pkey PRIMARY KEY (id);


--
-- Name: saldo_permiso uq_saldo_servidor; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.saldo_permiso
    ADD CONSTRAINT uq_saldo_servidor UNIQUE (servidor_id);


--
-- Name: usuario_servidor uq_usuario_servidor; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.usuario_servidor
    ADD CONSTRAINT uq_usuario_servidor UNIQUE (servidor_id);


--
-- Name: usuario_servidor usuario_servidor_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.usuario_servidor
    ADD CONSTRAINT usuario_servidor_pkey PRIMARY KEY (id);


--
-- Name: denominacion_puesto ux_den_puesto_codigo_legacy; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.denominacion_puesto
    ADD CONSTRAINT ux_den_puesto_codigo_legacy UNIQUE (codigo_legacy);


--
-- Name: servidor ux_servidor_numero_identificacion; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.servidor
    ADD CONSTRAINT ux_servidor_numero_identificacion UNIQUE (numero_identificacion);


--
-- Name: unidad_organica ux_uo_codigo_legacy; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.unidad_organica
    ADD CONSTRAINT ux_uo_codigo_legacy UNIQUE (codigo_legacy);


--
-- Name: vacacion_solicitud vacacion_solicitud_pkey; Type: CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.vacacion_solicitud
    ADD CONSTRAINT vacacion_solicitud_pkey PRIMARY KEY (id);


--
-- Name: idx_accion_personal_anexo_accion_id; Type: INDEX; Schema: core; Owner: -
--

CREATE INDEX idx_accion_personal_anexo_accion_id ON core.accion_personal_anexo USING btree (accion_personal_id);


--
-- Name: idx_auditoria_accion; Type: INDEX; Schema: core; Owner: -
--

CREATE INDEX idx_auditoria_accion ON core.auditoria USING btree (accion);


--
-- Name: idx_auditoria_created_at; Type: INDEX; Schema: core; Owner: -
--

CREATE INDEX idx_auditoria_created_at ON core.auditoria USING btree (created_at DESC);


--
-- Name: idx_auditoria_firmante; Type: INDEX; Schema: core; Owner: -
--

CREATE INDEX idx_auditoria_firmante ON core.auditoria USING btree (firmante_id);


--
-- Name: idx_auditoria_servidor_afectado; Type: INDEX; Schema: core; Owner: -
--

CREATE INDEX idx_auditoria_servidor_afectado ON core.auditoria USING btree (servidor_afectado_id);


--
-- Name: idx_biometrico_comando_pendientes; Type: INDEX; Schema: core; Owner: -
--

CREATE INDEX idx_biometrico_comando_pendientes ON core.biometrico_comando USING btree (dispositivo_id) WHERE (estado = 'PENDIENTE'::text);


--
-- Name: idx_biometrico_marcacion_fecha; Type: INDEX; Schema: core; Owner: -
--

CREATE INDEX idx_biometrico_marcacion_fecha ON core.biometrico_marcacion USING btree (fecha_hora);


--
-- Name: idx_biometrico_usuario_servidor; Type: INDEX; Schema: core; Owner: -
--

CREATE INDEX idx_biometrico_usuario_servidor ON core.biometrico_usuario USING btree (servidor_id);


--
-- Name: idx_cronograma_servidor_anio; Type: INDEX; Schema: core; Owner: -
--

CREATE INDEX idx_cronograma_servidor_anio ON core.cronograma_vacaciones_bloque USING btree (servidor_id, anio);


--
-- Name: idx_nivel_gestion_nombre; Type: INDEX; Schema: core; Owner: -
--

CREATE INDEX idx_nivel_gestion_nombre ON core.nivel_gestion USING btree (nombre);


--
-- Name: idx_notif_firma_cargo; Type: INDEX; Schema: core; Owner: -
--

CREATE INDEX idx_notif_firma_cargo ON core.notificacion_firma USING btree (cargo_id, leida);


--
-- Name: idx_proceso_institucional_nombre; Type: INDEX; Schema: core; Owner: -
--

CREATE INDEX idx_proceso_institucional_nombre ON core.proceso_institucional USING btree (nombre);


--
-- Name: ix_notificacion_recibido_servidor; Type: INDEX; Schema: core; Owner: -
--

CREATE INDEX ix_notificacion_recibido_servidor ON core.notificacion_recibido_servidor USING btree (servidor_id, leida);


--
-- Name: uq_accion_numero_elaboracion_tipo; Type: INDEX; Schema: core; Owner: -
--

CREATE UNIQUE INDEX uq_accion_numero_elaboracion_tipo ON core.accion_personal USING btree (numero_elaboracion, tipo_accion_id);


--
-- Name: ux_accionfirma_orden; Type: INDEX; Schema: core; Owner: -
--

CREATE UNIQUE INDEX ux_accionfirma_orden ON core.accion_firma USING btree (accion_id, orden);


--
-- Name: ux_asig_activa_por_puesto; Type: INDEX; Schema: core; Owner: -
--

CREATE UNIQUE INDEX ux_asig_activa_por_puesto ON core.asignacion_puesto USING btree (puesto_id) WHERE (estado = 'ACTIVA'::text);


--
-- Name: ux_asig_activa_puesto; Type: INDEX; Schema: core; Owner: -
--

CREATE UNIQUE INDEX ux_asig_activa_puesto ON core.asignacion_puesto USING btree (puesto_id) WHERE (estado = 'ACTIVA'::text);


--
-- Name: ux_asig_activa_servidor; Type: INDEX; Schema: core; Owner: -
--

CREATE UNIQUE INDEX ux_asig_activa_servidor ON core.asignacion_puesto USING btree (servidor_id) WHERE (estado = 'ACTIVA'::text);


--
-- Name: ux_asignacion_puesto_servidor_activa; Type: INDEX; Schema: core; Owner: -
--

CREATE UNIQUE INDEX ux_asignacion_puesto_servidor_activa ON core.asignacion_puesto USING btree (servidor_id) WHERE (estado = 'ACTIVA'::text);


--
-- Name: ux_firmante_cedula; Type: INDEX; Schema: core; Owner: -
--

CREATE UNIQUE INDEX ux_firmante_cedula ON core.firmante USING btree (numero_identificacion) WHERE (numero_identificacion IS NOT NULL);


--
-- Name: ux_puesto_reg_mod_partida; Type: INDEX; Schema: core; Owner: -
--

CREATE UNIQUE INDEX ux_puesto_reg_mod_partida ON core.puesto USING btree (regimen_laboral_id, codigo_modalidad_laboral, partida_individual, denominacion_puesto_id);


--
-- Name: ux_tipoaccionfirma_orden; Type: INDEX; Schema: core; Owner: -
--

CREATE UNIQUE INDEX ux_tipoaccionfirma_orden ON core.tipo_accion_firma USING btree (tipo_accion_id, orden) WHERE (activo = true);


--
-- Name: accion_situacion_propuesta trg_accion_situacion_propuesta_updated; Type: TRIGGER; Schema: core; Owner: -
--

CREATE TRIGGER trg_accion_situacion_propuesta_updated BEFORE UPDATE ON core.accion_situacion_propuesta FOR EACH ROW EXECUTE FUNCTION core.set_updated_at();


--
-- Name: saldo_permiso trg_saldo_permiso_updated_at; Type: TRIGGER; Schema: core; Owner: -
--

CREATE TRIGGER trg_saldo_permiso_updated_at BEFORE UPDATE ON core.saldo_permiso FOR EACH ROW EXECUTE FUNCTION core.set_updated_at();


--
-- Name: accion_personal trg_set_numero_elaboracion; Type: TRIGGER; Schema: core; Owner: -
--

CREATE TRIGGER trg_set_numero_elaboracion BEFORE INSERT ON core.accion_personal FOR EACH ROW EXECUTE FUNCTION core.fn_set_numero_elaboracion();


--
-- Name: accion_firma accion_firma_accion_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_firma
    ADD CONSTRAINT accion_firma_accion_id_fkey FOREIGN KEY (accion_id) REFERENCES core.accion_personal(id) ON DELETE CASCADE;


--
-- Name: accion_firma accion_firma_cargo_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_firma
    ADD CONSTRAINT accion_firma_cargo_id_fkey FOREIGN KEY (cargo_id) REFERENCES core.cargo(id);


--
-- Name: accion_firma accion_firma_firmante_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_firma
    ADD CONSTRAINT accion_firma_firmante_id_fkey FOREIGN KEY (firmante_id) REFERENCES core.firmante(id);


--
-- Name: accion_firma accion_firma_servidor_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_firma
    ADD CONSTRAINT accion_firma_servidor_id_fkey FOREIGN KEY (servidor_id) REFERENCES core.servidor(id);


--
-- Name: accion_personal_anexo accion_personal_anexo_accion_personal_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_personal_anexo
    ADD CONSTRAINT accion_personal_anexo_accion_personal_id_fkey FOREIGN KEY (accion_personal_id) REFERENCES core.accion_personal(id) ON DELETE CASCADE;


--
-- Name: accion_personal accion_personal_nivel_gestion_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_personal
    ADD CONSTRAINT accion_personal_nivel_gestion_id_fkey FOREIGN KEY (nivel_gestion_id) REFERENCES core.nivel_gestion(id);


--
-- Name: accion_personal accion_personal_proceso_institucional_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_personal
    ADD CONSTRAINT accion_personal_proceso_institucional_id_fkey FOREIGN KEY (proceso_institucional_id) REFERENCES core.proceso_institucional(id);


--
-- Name: accion_personal accion_personal_puesto_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_personal
    ADD CONSTRAINT accion_personal_puesto_id_fkey FOREIGN KEY (puesto_id) REFERENCES core.puesto(id);


--
-- Name: accion_personal accion_personal_servidor_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_personal
    ADD CONSTRAINT accion_personal_servidor_id_fkey FOREIGN KEY (servidor_id) REFERENCES core.servidor(id);


--
-- Name: accion_personal accion_personal_tipo_accion_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_personal
    ADD CONSTRAINT accion_personal_tipo_accion_id_fkey FOREIGN KEY (tipo_accion_id) REFERENCES core.tipo_accion(id);


--
-- Name: accion_situacion_propuesta accion_situacion_propuesta_accion_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_situacion_propuesta
    ADD CONSTRAINT accion_situacion_propuesta_accion_id_fkey FOREIGN KEY (accion_id) REFERENCES core.accion_personal(id) ON DELETE CASCADE;


--
-- Name: accion_situacion_propuesta accion_situacion_propuesta_denominacion_puesto_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_situacion_propuesta
    ADD CONSTRAINT accion_situacion_propuesta_denominacion_puesto_id_fkey FOREIGN KEY (denominacion_puesto_id) REFERENCES core.denominacion_puesto(id);


--
-- Name: accion_situacion_propuesta accion_situacion_propuesta_escala_ocupacional_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_situacion_propuesta
    ADD CONSTRAINT accion_situacion_propuesta_escala_ocupacional_id_fkey FOREIGN KEY (escala_ocupacional_id) REFERENCES core.escala_ocupacional(id);


--
-- Name: accion_situacion_propuesta accion_situacion_propuesta_unidad_organica_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_situacion_propuesta
    ADD CONSTRAINT accion_situacion_propuesta_unidad_organica_id_fkey FOREIGN KEY (unidad_organica_id) REFERENCES core.unidad_organica(id);


--
-- Name: asignacion_puesto asignacion_puesto_puesto_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.asignacion_puesto
    ADD CONSTRAINT asignacion_puesto_puesto_id_fkey FOREIGN KEY (puesto_id) REFERENCES core.puesto(id);


--
-- Name: asignacion_puesto asignacion_puesto_servidor_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.asignacion_puesto
    ADD CONSTRAINT asignacion_puesto_servidor_id_fkey FOREIGN KEY (servidor_id) REFERENCES core.servidor(id);


--
-- Name: auditoria auditoria_firmante_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.auditoria
    ADD CONSTRAINT auditoria_firmante_id_fkey FOREIGN KEY (firmante_id) REFERENCES core.firmante(id);


--
-- Name: auditoria auditoria_servidor_afectado_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.auditoria
    ADD CONSTRAINT auditoria_servidor_afectado_id_fkey FOREIGN KEY (servidor_afectado_id) REFERENCES core.servidor(id);


--
-- Name: biometrico_comando biometrico_comando_dispositivo_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.biometrico_comando
    ADD CONSTRAINT biometrico_comando_dispositivo_id_fkey FOREIGN KEY (dispositivo_id) REFERENCES core.biometrico_dispositivo(id);


--
-- Name: biometrico_dispositivo biometrico_dispositivo_unidad_organica_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.biometrico_dispositivo
    ADD CONSTRAINT biometrico_dispositivo_unidad_organica_id_fkey FOREIGN KEY (unidad_organica_id) REFERENCES core.unidad_organica(id);


--
-- Name: biometrico_horario_config biometrico_horario_config_regimen_laboral_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.biometrico_horario_config
    ADD CONSTRAINT biometrico_horario_config_regimen_laboral_id_fkey FOREIGN KEY (regimen_laboral_id) REFERENCES core.regimen_laboral(id);


--
-- Name: biometrico_horario_config biometrico_horario_config_updated_by_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.biometrico_horario_config
    ADD CONSTRAINT biometrico_horario_config_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES core.firmante(id);


--
-- Name: biometrico_marcacion biometrico_marcacion_dispositivo_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.biometrico_marcacion
    ADD CONSTRAINT biometrico_marcacion_dispositivo_id_fkey FOREIGN KEY (dispositivo_id) REFERENCES core.biometrico_dispositivo(id);


--
-- Name: biometrico_usuario biometrico_usuario_dispositivo_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.biometrico_usuario
    ADD CONSTRAINT biometrico_usuario_dispositivo_id_fkey FOREIGN KEY (dispositivo_id) REFERENCES core.biometrico_dispositivo(id);


--
-- Name: biometrico_usuario biometrico_usuario_mapeado_por_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.biometrico_usuario
    ADD CONSTRAINT biometrico_usuario_mapeado_por_fkey FOREIGN KEY (mapeado_por) REFERENCES core.firmante(id);


--
-- Name: biometrico_usuario biometrico_usuario_servidor_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.biometrico_usuario
    ADD CONSTRAINT biometrico_usuario_servidor_id_fkey FOREIGN KEY (servidor_id) REFERENCES core.servidor(id);


--
-- Name: cronograma_vacaciones_bloque cronograma_vacaciones_bloque_created_by_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.cronograma_vacaciones_bloque
    ADD CONSTRAINT cronograma_vacaciones_bloque_created_by_fkey FOREIGN KEY (created_by) REFERENCES core.firmante(id);


--
-- Name: cronograma_vacaciones_bloque cronograma_vacaciones_bloque_servidor_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.cronograma_vacaciones_bloque
    ADD CONSTRAINT cronograma_vacaciones_bloque_servidor_id_fkey FOREIGN KEY (servidor_id) REFERENCES core.servidor(id);


--
-- Name: firmante fk_firmante_cargo; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.firmante
    ADD CONSTRAINT fk_firmante_cargo FOREIGN KEY (cargo_id) REFERENCES core.cargo(id);


--
-- Name: accion_situacion_propuesta fk_propuesta_nivel; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_situacion_propuesta
    ADD CONSTRAINT fk_propuesta_nivel FOREIGN KEY (nivel_gestion_id) REFERENCES core.nivel_gestion(id);


--
-- Name: accion_situacion_propuesta fk_propuesta_proceso; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.accion_situacion_propuesta
    ADD CONSTRAINT fk_propuesta_proceso FOREIGN KEY (proceso_institucional_id) REFERENCES core.proceso_institucional(id);


--
-- Name: puesto fk_puesto_escala; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.puesto
    ADD CONSTRAINT fk_puesto_escala FOREIGN KEY (escala_ocupacional_id) REFERENCES core.escala_ocupacional(id);


--
-- Name: notificacion_firma notificacion_firma_accion_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.notificacion_firma
    ADD CONSTRAINT notificacion_firma_accion_id_fkey FOREIGN KEY (accion_id) REFERENCES core.accion_personal(id);


--
-- Name: notificacion_firma notificacion_firma_cargo_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.notificacion_firma
    ADD CONSTRAINT notificacion_firma_cargo_id_fkey FOREIGN KEY (cargo_id) REFERENCES core.cargo(id);


--
-- Name: notificacion_permiso notificacion_permiso_cronograma_bloque_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.notificacion_permiso
    ADD CONSTRAINT notificacion_permiso_cronograma_bloque_id_fkey FOREIGN KEY (cronograma_bloque_id) REFERENCES core.cronograma_vacaciones_bloque(id);


--
-- Name: notificacion_permiso notificacion_permiso_firmante_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.notificacion_permiso
    ADD CONSTRAINT notificacion_permiso_firmante_id_fkey FOREIGN KEY (firmante_id) REFERENCES core.firmante(id);


--
-- Name: notificacion_permiso notificacion_permiso_servidor_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.notificacion_permiso
    ADD CONSTRAINT notificacion_permiso_servidor_id_fkey FOREIGN KEY (servidor_id) REFERENCES core.servidor(id);


--
-- Name: notificacion_permiso notificacion_permiso_solicitud_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.notificacion_permiso
    ADD CONSTRAINT notificacion_permiso_solicitud_id_fkey FOREIGN KEY (solicitud_id) REFERENCES core.permiso_solicitud(id);


--
-- Name: notificacion_permiso notificacion_permiso_vacacion_solicitud_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.notificacion_permiso
    ADD CONSTRAINT notificacion_permiso_vacacion_solicitud_id_fkey FOREIGN KEY (vacacion_solicitud_id) REFERENCES core.vacacion_solicitud(id);


--
-- Name: notificacion_recibido_servidor notificacion_recibido_servidor_accion_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.notificacion_recibido_servidor
    ADD CONSTRAINT notificacion_recibido_servidor_accion_id_fkey FOREIGN KEY (accion_id) REFERENCES core.accion_personal(id) ON DELETE CASCADE;


--
-- Name: notificacion_recibido_servidor notificacion_recibido_servidor_servidor_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.notificacion_recibido_servidor
    ADD CONSTRAINT notificacion_recibido_servidor_servidor_id_fkey FOREIGN KEY (servidor_id) REFERENCES core.servidor(id);


--
-- Name: permiso_movimiento permiso_movimiento_creado_por_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.permiso_movimiento
    ADD CONSTRAINT permiso_movimiento_creado_por_fkey FOREIGN KEY (creado_por) REFERENCES core.firmante(id);


--
-- Name: permiso_movimiento permiso_movimiento_servidor_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.permiso_movimiento
    ADD CONSTRAINT permiso_movimiento_servidor_id_fkey FOREIGN KEY (servidor_id) REFERENCES core.servidor(id);


--
-- Name: permiso_movimiento permiso_movimiento_solicitud_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.permiso_movimiento
    ADD CONSTRAINT permiso_movimiento_solicitud_id_fkey FOREIGN KEY (solicitud_id) REFERENCES core.permiso_solicitud(id);


--
-- Name: permiso_solicitud permiso_solicitud_jefe_firmante_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.permiso_solicitud
    ADD CONSTRAINT permiso_solicitud_jefe_firmante_id_fkey FOREIGN KEY (jefe_firmante_id) REFERENCES core.firmante(id);


--
-- Name: permiso_solicitud permiso_solicitud_permiso_tipo_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.permiso_solicitud
    ADD CONSTRAINT permiso_solicitud_permiso_tipo_id_fkey FOREIGN KEY (permiso_tipo_id) REFERENCES core.permiso_tipo(id);


--
-- Name: permiso_solicitud permiso_solicitud_servidor_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.permiso_solicitud
    ADD CONSTRAINT permiso_solicitud_servidor_id_fkey FOREIGN KEY (servidor_id) REFERENCES core.servidor(id);


--
-- Name: permiso_solicitud permiso_solicitud_unidad_organica_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.permiso_solicitud
    ADD CONSTRAINT permiso_solicitud_unidad_organica_id_fkey FOREIGN KEY (unidad_organica_id) REFERENCES core.unidad_organica(id);


--
-- Name: puesto puesto_denominacion_puesto_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.puesto
    ADD CONSTRAINT puesto_denominacion_puesto_id_fkey FOREIGN KEY (denominacion_puesto_id) REFERENCES core.denominacion_puesto(id);


--
-- Name: puesto puesto_regimen_laboral_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.puesto
    ADD CONSTRAINT puesto_regimen_laboral_id_fkey FOREIGN KEY (regimen_laboral_id) REFERENCES core.regimen_laboral(id);


--
-- Name: puesto puesto_unidad_organica_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.puesto
    ADD CONSTRAINT puesto_unidad_organica_id_fkey FOREIGN KEY (unidad_organica_id) REFERENCES core.unidad_organica(id);


--
-- Name: saldo_permiso saldo_permiso_servidor_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.saldo_permiso
    ADD CONSTRAINT saldo_permiso_servidor_id_fkey FOREIGN KEY (servidor_id) REFERENCES core.servidor(id);


--
-- Name: tipo_accion_firma tipo_accion_firma_cargo_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.tipo_accion_firma
    ADD CONSTRAINT tipo_accion_firma_cargo_id_fkey FOREIGN KEY (cargo_id) REFERENCES core.cargo(id);


--
-- Name: tipo_accion_firma tipo_accion_firma_tipo_accion_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.tipo_accion_firma
    ADD CONSTRAINT tipo_accion_firma_tipo_accion_id_fkey FOREIGN KEY (tipo_accion_id) REFERENCES core.tipo_accion(id);


--
-- Name: unidad_duplicado_descartado unidad_duplicado_descartado_descartado_por_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.unidad_duplicado_descartado
    ADD CONSTRAINT unidad_duplicado_descartado_descartado_por_fkey FOREIGN KEY (descartado_por) REFERENCES core.firmante(id);


--
-- Name: unidad_duplicado_descartado unidad_duplicado_descartado_unidad_excel_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.unidad_duplicado_descartado
    ADD CONSTRAINT unidad_duplicado_descartado_unidad_excel_id_fkey FOREIGN KEY (unidad_excel_id) REFERENCES core.unidad_organica(id) ON DELETE CASCADE;


--
-- Name: unidad_duplicado_descartado unidad_duplicado_descartado_unidad_manual_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.unidad_duplicado_descartado
    ADD CONSTRAINT unidad_duplicado_descartado_unidad_manual_id_fkey FOREIGN KEY (unidad_manual_id) REFERENCES core.unidad_organica(id) ON DELETE CASCADE;


--
-- Name: unidad_organica unidad_organica_jefe_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.unidad_organica
    ADD CONSTRAINT unidad_organica_jefe_id_fkey FOREIGN KEY (jefe_id) REFERENCES core.firmante(id);


--
-- Name: unidad_organica unidad_organica_jefe_superior_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.unidad_organica
    ADD CONSTRAINT unidad_organica_jefe_superior_id_fkey FOREIGN KEY (jefe_superior_id) REFERENCES core.firmante(id);


--
-- Name: unidad_organica unidad_organica_unidad_padre_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.unidad_organica
    ADD CONSTRAINT unidad_organica_unidad_padre_id_fkey FOREIGN KEY (unidad_padre_id) REFERENCES core.unidad_organica(id) ON DELETE SET NULL;


--
-- Name: usuario_servidor usuario_servidor_servidor_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.usuario_servidor
    ADD CONSTRAINT usuario_servidor_servidor_id_fkey FOREIGN KEY (servidor_id) REFERENCES core.servidor(id);


--
-- Name: vacacion_solicitud vacacion_solicitud_gerente_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.vacacion_solicitud
    ADD CONSTRAINT vacacion_solicitud_gerente_id_fkey FOREIGN KEY (gerente_id) REFERENCES core.firmante(id);


--
-- Name: vacacion_solicitud vacacion_solicitud_jefe_firmante_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.vacacion_solicitud
    ADD CONSTRAINT vacacion_solicitud_jefe_firmante_id_fkey FOREIGN KEY (jefe_firmante_id) REFERENCES core.firmante(id);


--
-- Name: vacacion_solicitud vacacion_solicitud_servidor_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.vacacion_solicitud
    ADD CONSTRAINT vacacion_solicitud_servidor_id_fkey FOREIGN KEY (servidor_id) REFERENCES core.servidor(id);


--
-- Name: vacacion_solicitud vacacion_solicitud_uath_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: -
--

ALTER TABLE ONLY core.vacacion_solicitud
    ADD CONSTRAINT vacacion_solicitud_uath_id_fkey FOREIGN KEY (uath_id) REFERENCES core.firmante(id);


--
-- PostgreSQL database dump complete
--


