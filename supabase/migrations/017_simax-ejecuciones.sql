-- ============================================================
--  017 · EJECUCIONES DEL ROBOT SIMAX
--  Correr en el SQL editor (después de 016).
-- ============================================================
--
--  Por qué existe
--  --------------
--  El robot SIMAX (repo carlosq51/simax-robot, PowerShell en una laptop)
--  registra en SIMAX los movimientos de ubicación de cada VIN. Antes se
--  manejaba solo desde la laptop: se copiaba lista.xlsx a la carpeta, se
--  elegía la opción en INICIAR.bat y el reporte quedaba en un Excel allí.
--  Ahora la lista se manda desde Admin → Robot SIMAX, el avance se ve en
--  la app y el reporte (qué se escribió, dónde y qué no) queda aquí.
--
--  Una fila = una corrida del robot (pedida desde la app o empezada a mano
--  en la laptop). El avance segundo a segundo NO se guarda: vive en memoria
--  del servidor mientras dura (routes/simax.js). Aquí van el pedido, el
--  último avance al terminar y el reporte.
--
--  Quién escribe: routes/simax.js.
-- ============================================================

BEGIN;

DO $$ BEGIN
  CREATE TYPE tipo_simax_ejecucion AS ENUM ('GRUPOS', 'UNO');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE modo_simax_ejecucion AS ENUM ('REAL', 'PRUEBA');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE estado_simax_ejecucion AS ENUM
    ('PENDIENTE', 'EN_CURSO', 'TERMINADA', 'DETENIDA', 'CANCELADA', 'ERROR');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE origen_simax_ejecucion AS ENUM ('APP', 'LAPTOP');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS simax_ejecuciones (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tipo                    tipo_simax_ejecucion NOT NULL,
  modo                    modo_simax_ejecucion NOT NULL,
  estado                  estado_simax_ejecucion NOT NULL DEFAULT 'PENDIENTE',
  origen                  origen_simax_ejecucion NOT NULL DEFAULT 'APP',
  vin_prueba              text,
  max_vin                 integer CHECK (max_vin IS NULL OR max_vin >= 0),
  lista                   jsonb,
  total_vin               integer NOT NULL DEFAULT 0,
  solicitado_por          text NOT NULL,
  solicitado_por_user_id  uuid REFERENCES usuarios(id) ON DELETE SET NULL,
  equipo                  text,
  iniciada_at             timestamptz,
  terminada_at            timestamptz,
  progreso                jsonb,
  eventos                 jsonb NOT NULL DEFAULT '[]'::jsonb,
  reporte                 jsonb,
  resumen                 jsonb NOT NULL DEFAULT '{}'::jsonb,
  error                   text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS simax_ejecuciones_created_idx ON simax_ejecuciones (created_at DESC);
CREATE INDEX IF NOT EXISTS simax_ejecuciones_abiertas_idx ON simax_ejecuciones (estado)
  WHERE estado IN ('PENDIENTE', 'EN_CURSO');

ALTER TABLE simax_ejecuciones ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE simax_ejecuciones IS
  'Corridas del robot SIMAX (carlosq51/simax-robot) pedidas desde Admin o empezadas en la laptop. La escribe routes/simax.js; el avance en vivo está en memoria del servidor.';
COMMENT ON COLUMN simax_ejecuciones.tipo IS 'GRUPOS = Grupos-SIMAX.ps1 (una pasada por ubicación de origen); UNO = Robot-SIMAX.ps1 (VIN por VIN).';
COMMENT ON COLUMN simax_ejecuciones.modo IS 'PRUEBA no guarda nada en SIMAX (deja la ventana Mantenimiento abierta para revisar); REAL registra.';
COMMENT ON COLUMN simax_ejecuciones.lista IS 'La lista enviada: [{vin, fe, fs}] con fechas dd/MM/yyyy HH:mm. NULL si se empezó a mano en la laptop.';
COMMENT ON COLUMN simax_ejecuciones.progreso IS 'Último progreso.json del robot al terminar (estado, fase, mensaje, captura si hubo error).';
COMMENT ON COLUMN simax_ejecuciones.eventos IS 'Cambios de fase/estado durante la corrida: [{at, estado, fase, mensaje}] (máx. 120).';
COMMENT ON COLUMN simax_ejecuciones.reporte IS 'Reporte_*.json del robot: {tipo, modo, generado, hojas:[{nombre, headers, rows}]} con las hojas del Excel + "Esta ejecucion".';
COMMENT ON COLUMN simax_ejecuciones.resumen IS 'Cuentas del reporte (lib/simax-lista.js → resumirReporteSimax_): total, registrados, incompletos, noRegistrados, escritos…';

CREATE OR REPLACE FUNCTION glp_simax_ejecuciones_touch_()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS simax_ejecuciones_touch ON simax_ejecuciones;
CREATE TRIGGER simax_ejecuciones_touch BEFORE UPDATE ON simax_ejecuciones FOR EACH ROW
  EXECUTE FUNCTION glp_simax_ejecuciones_touch_();

DROP TRIGGER IF EXISTS trg_user_ids ON simax_ejecuciones;
CREATE TRIGGER trg_user_ids BEFORE INSERT OR UPDATE ON simax_ejecuciones FOR EACH ROW
  EXECUTE FUNCTION glp_rellenar_user_ids_('solicitado_por','solicitado_por_user_id');

COMMIT;
