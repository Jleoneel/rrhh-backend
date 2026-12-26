-- N-14: registro de la acumulación mensual de vacaciones.
--
-- Antes no quedaba constancia de qué meses se habían acumulado: si el backend
-- estaba apagado el día que tocaba, ese mes se perdía, y con dos instancias se
-- sumaba dos veces. La clave primaria (servidor, período) garantiza un único
-- resultado por servidor y mes; los meses sin fila son los que faltan.
--
-- Solo DDL y tablas nuevas: no modifica saldos. El backend anterior las ignora.

CREATE TABLE core.saldo_acumulacion (
    servidor_id uuid NOT NULL,
    periodo date NOT NULL,
    fecha_corresponde date NOT NULL,
    horas numeric(5,2) NOT NULL,
    resultado text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT saldo_acumulacion_pkey PRIMARY KEY (servidor_id, periodo),
    CONSTRAINT saldo_acumulacion_servidor_id_fkey FOREIGN KEY (servidor_id) REFERENCES core.servidor(id),
    CONSTRAINT ck_saldo_acumulacion_periodo CHECK (EXTRACT(DAY FROM periodo) = 1),
    CONSTRAINT ck_saldo_acumulacion_horas CHECK (horas >= 0),
    CONSTRAINT ck_saldo_acumulacion_resultado CHECK (resultado IN ('ACUMULADO', 'TOPE', 'NO_ACTIVO', 'SIN_FECHA_INGRESO', 'YA_ACUMULADO'))
);

COMMENT ON TABLE core.saldo_acumulacion IS
    'Una fila por servidor y mes ya resuelto por acumularSaldos.job.js, también cuando no correspondía sumar horas.';

CREATE TABLE core.saldo_acumulacion_inicio (
    unico boolean DEFAULT true NOT NULL,
    desde date NOT NULL,
    CONSTRAINT saldo_acumulacion_inicio_pkey PRIMARY KEY (unico),
    CONSTRAINT ck_saldo_acumulacion_inicio_unico CHECK (unico)
);

COMMENT ON TABLE core.saldo_acumulacion_inicio IS
    'Fecha desde la que se recuperan meses pendientes. La fija la primera ejecución; los meses anteriores no se tocan.';
