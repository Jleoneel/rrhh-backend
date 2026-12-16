-- 01B.4B — Recursos y notificaciones (decisión D-07 del PO; P4-06: estado de
-- lectura INDIVIDUAL por trabajador).
--
-- core.notificacion_firma se dirige a un CARGO (cargo_id), no a una persona, y
-- un cargo puede tener varios titulares vigentes (cargos equivalentes). Hasta
-- ahora la marca `leida` era única por notificación: si un titular la leía,
-- desaparecía para los demás. Esta tabla registra la lectura de cada firmante.
--
-- Registros históricos: la columna `leida` NO se modifica ni se elimina. Las
-- notificaciones con `leida = true` anteriores a esta migración se siguen
-- considerando leídas para todos (no se sabe quién las leyó y reactivarlas
-- generaría avisos antiguos). El backend nuevo deja de escribir `leida`: a
-- partir de aquí la lectura de cada persona está solo en esta tabla.
--
-- Conservadora: solo DDL; tabla nueva y vacía; ningún dato existente cambia.
-- Compatible con el backend anterior, que no lee esta tabla (en una reversión
-- las lecturas individuales posteriores se ignoran: ver informe 01B.4B).

CREATE TABLE core.notificacion_firma_lectura (
    notificacion_id uuid NOT NULL,
    firmante_id uuid NOT NULL,
    leida_en timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT notificacion_firma_lectura_pkey PRIMARY KEY (notificacion_id, firmante_id),
    CONSTRAINT fk_notificacion_firma_lectura_notificacion FOREIGN KEY (notificacion_id)
        REFERENCES core.notificacion_firma(id) ON DELETE CASCADE,
    CONSTRAINT fk_notificacion_firma_lectura_firmante FOREIGN KEY (firmante_id)
        REFERENCES core.firmante(id) ON DELETE CASCADE
);

CREATE INDEX idx_notificacion_firma_lectura_firmante
    ON core.notificacion_firma_lectura USING btree (firmante_id);

COMMENT ON TABLE core.notificacion_firma_lectura IS
    'Lectura individual de core.notificacion_firma por cada firmante titular del cargo destinatario (01B.4B, P4-06).';

COMMENT ON COLUMN core.notificacion_firma.leida IS
    'Histórica (anterior a 01B.4B): marca de lectura compartida por cargo. El backend ya no la escribe; la lectura individual está en core.notificacion_firma_lectura.';
