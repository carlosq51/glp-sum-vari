-- ============================================================
--  018 · LISTA DEL DÍA: FECHAS OCULTAS Y ESCANEOS DEL MOVILIZADOR
--  Correr en el SQL editor (después de 017).
-- ============================================================
--
--  Por qué existe
--  --------------
--  1. Fechas ocultas. A veces se carga en la hoja una tanda de carros que
--     todavía no se puede convertir (caso que lo pidió, 2026-12-03: 42 equipos
--     sin kit de conversión). Si el movilizador los ve, los trae, y en el
--     taller no hay con qué trabajarlos. El ADMIN oculta el día de pedido
--     entero (fecha_asignacion de lista_diaria_activa) desde Admin →
--     Movilizador; la Lista del día del movilizador deja de mostrarlo. No se
--     borra nada de la hoja: al mostrar la fecha otra vez, vuelven.
--
--  2. Escaneos. Cada VIN que el movilizador lee con la cámara en su vista
--     queda aquí. Sirve para dos cosas:
--       · cuántos carros escanea por día (solo lo ve ADMIN);
--       · si el carro escaneado era de una fecha oculta, el celular guarda por
--         detrás dónde estaba (GPS), sin avisarle. Así, cuando llegan los kits,
--         ya se sabe dónde buscar esos carros.
--     El celular manda el escaneo aunque esté sin señal: lo guarda y lo sube
--     después. Por eso `escaneado_at` es la hora del celular y `created_at`
--     la de llegada.
--
--  Quién escribe: routes/movilizador.js.
-- ============================================================

BEGIN;

CREATE TABLE IF NOT EXISTS movilizador_fechas_ocultas (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fecha_lista            date NOT NULL UNIQUE,
  motivo                 text NOT NULL DEFAULT '',
  ocultado_por           text NOT NULL DEFAULT '',
  ocultado_por_user_id   uuid REFERENCES usuarios(id) ON DELETE SET NULL,
  created_at             timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE movilizador_fechas_ocultas ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE movilizador_fechas_ocultas IS
  'Días de la lista diaria (lista_diaria_activa.fecha_asignacion) que el ADMIN ocultó al movilizador, p. ej. carros sin kit. La escribe routes/movilizador.js.';
COMMENT ON COLUMN movilizador_fechas_ocultas.fecha_lista IS 'Día de pedido oculto: igual a lista_diaria_activa.fecha_asignacion.';

DO $$ BEGIN
  CREATE TYPE tipo_escaneo_movilizador AS ENUM ('LISTA', 'INGRESO', 'SALIDA');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS movilizador_escaneos (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vin                     text NOT NULL,
  tipo                    tipo_escaneo_movilizador NOT NULL,
  escaneado_por           text NOT NULL DEFAULT '',
  escaneado_por_user_id   uuid REFERENCES usuarios(id) ON DELETE SET NULL,
  escaneado_at            timestamptz NOT NULL,
  en_lista                boolean NOT NULL DEFAULT false,
  oculto                  boolean NOT NULL DEFAULT false,
  fecha_lista             date,
  latitud                 double precision,
  longitud                double precision,
  precision_metros        real,
  created_at              timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS movilizador_escaneos_escaneado_idx ON movilizador_escaneos (escaneado_at DESC);
CREATE INDEX IF NOT EXISTS movilizador_escaneos_ocultos_idx ON movilizador_escaneos (vin, escaneado_at DESC)
  WHERE oculto;
-- El celular reintenta lo que mandó sin señal: el mismo VIN, persona y
-- momento no entra dos veces.
CREATE UNIQUE INDEX IF NOT EXISTS movilizador_escaneos_unico_idx
  ON movilizador_escaneos (vin, escaneado_por, escaneado_at);

ALTER TABLE movilizador_escaneos ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE movilizador_escaneos IS
  'Cada VIN leído con la cámara en la vista Movilizador. Productividad por día (solo ADMIN) y ubicación de carros de fechas ocultas. La escribe routes/movilizador.js.';
COMMENT ON COLUMN movilizador_escaneos.tipo IS 'Desde qué pantalla se escaneó: LISTA (Lista del día), INGRESO o SALIDA.';
COMMENT ON COLUMN movilizador_escaneos.escaneado_at IS 'Hora del celular al escanear (puede llegar tarde si estaba sin señal).';
COMMENT ON COLUMN movilizador_escaneos.en_lista IS 'El VIN estaba en lista_diaria_activa al llegar el escaneo.';
COMMENT ON COLUMN movilizador_escaneos.oculto IS 'El VIN era de una fecha oculta (movilizador_fechas_ocultas): el celular mandó su GPS sin avisar.';
COMMENT ON COLUMN movilizador_escaneos.latitud IS 'Solo en escaneos ocultos: posición del celular al escanear.';

DROP TRIGGER IF EXISTS trg_user_ids ON movilizador_fechas_ocultas;
CREATE TRIGGER trg_user_ids BEFORE INSERT OR UPDATE ON movilizador_fechas_ocultas FOR EACH ROW
  EXECUTE FUNCTION glp_rellenar_user_ids_('ocultado_por','ocultado_por_user_id');
DROP TRIGGER IF EXISTS trg_user_ids ON movilizador_escaneos;
CREATE TRIGGER trg_user_ids BEFORE INSERT OR UPDATE ON movilizador_escaneos FOR EACH ROW
  EXECUTE FUNCTION glp_rellenar_user_ids_('escaneado_por','escaneado_por_user_id');

COMMIT;
