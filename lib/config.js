// =========================
// lib/config.js
// FUENTE ÚNICA de configuración operativa del sistema.
//
// Regla: NINGÚN número operativo (intervalo, meta, límite, TTL) vive
// hardcodeado en rutas o vistas. Todos nacen aquí como default documentado
// y pueden sobreescribirse desde la tabla app_config (editable por Admin
// sin redeploy). El frontend los recibe vía GET /api/config.
// =========================

import { supabaseHeaders_ } from "./supabase.js";
import { jornadaPeru_ } from "./utils.js";

// ─── Defaults documentados ────────────────────────────────────────────────────
// Cada clave existe en UN solo lugar. app_config puede sobreescribir cualquiera.
export const CONFIG_DEFAULTS = {
  // ── Metas de producción (editables en Admin) ──
  META_DIARIA:   33,   // carros convertidos objetivo por día (grupal, jornada completa)
  META_CALIDAD:  22,   // inspecciones de calidad objetivo por día
  META_MENSUAL:  60,   // objetivo mensual por técnico
  META_CARROS_TEC: 2,  // carros COMPLETOS por técnico/día antes de emparejarse en dupla

  // ── Proyección del día (lib/proyeccion.js) ──
  // META_DIARIA queda como GUÍA; la proyección dice cuánto cabe esperar con la
  // gente que marcó asistencia. Lo de después del fin de turno es hora extra y
  // solo cuenta para quien el admin anotó que se queda.
  PROYECCION_INICIO_TURNO:     "07:00", // desde aquí se reparte la meta guía
  PROYECCION_FIN_TURNO:        "16:30", // fin del turno normal: la meta guía se cumple aquí
  PROYECCION_DIAS_CALIBRACION: 30,      // días hacia atrás para medir la tasa
  PROYECCION_MIN_PRESENTES:    5,       // días con menos marcas no se usan (QR caído)

  // ── Forma de la jornada (la usa el LIVE para saber si el taller va a tiempo) ──
  //
  // META_DIARIA es el objetivo de una jornada COMPLETA. El sábado se trabaja
  // medio día, así que su objetivo es la mitad y el domingo es cero — igual que
  // en la hoja de producción diaria, para que los dos números coincidan.
  JORNADA_SABADO_FACTOR: 0.5,   // peso del sábado (0 lo excluye, 1 lo iguala a un día normal)

  // Ventana horaria real del taller, que cruza la medianoche (hay turno noche).
  // El LIVE la usa para prorratear: "van 12 y a esta hora deberían ir 17". Sin
  // ella, un 40 % a las 07:00 y un 40 % a las 22:00 se leen igual.
  // El fin son las 02:00 y no la 01:00 porque la última franja recoge hasta
  // esa hora (ver LIVE_CORTES). Si la ventana del día acabara antes, un carro
  // cerrado a la 01:40 saldría en la tabla de cortes y no en el pulso horario.
  LIVE_JORNADA_INICIO: "05:00",
  LIVE_JORNADA_FIN:    "02:00",

  // Las franjas con las que el taller lee el día: `desde-hasta|etiqueta`.
  //
  // El rango y la etiqueta no coinciden, y es a propósito. El primer turno se
  // anuncia a las 07:00 pero entre las 05:00 y las 07:00 se cierran carros que
  // tienen que contar. La franja de noche se anuncia hasta la 01:00 pero quien
  // cierra a la 01:40 estaba en ese turno: el rango llega a las 02:00, la misma
  // regla que la hoja de cálculo (gas/REP_DASHBOARD.js).
  //
  // Cambiarlas aquí o en app_config recoloca la tabla sin tocar código: son una
  // decisión de turnos, no de programa.
  LIVE_CORTES: [
    "05:00-10:30|07:00–10:30",
    "10:30-13:00",
    "13:00-16:30",
    "16:30-19:30",
    "19:30-23:00",
    "23:00-02:00|23:00–01:00",
  ].join(","),

  // Cuánto se guarda el acumulado del mes de días YA CERRADOS. No cambia solo,
  // así que se relee poco; lo de hoy siempre se calcula en vivo aparte.
  LIVE_CACHE_MES_MS: 6 * 60 * 60 * 1000,
  // Techo de filas al reconstruir el mes (≈2 mitades por carro, 30 días).
  LIM_ASG_MES: 6000,

  // ── Horarios de pausa programada (editables en Admin) ──
  // El servidor pausa TODAS las OTs al INICIO de comida y las reanuda al FIN
  // (solo lo que él mismo pausó). Ver lib/pausa-masiva.js. El horario de
  // descanso NO pausa: sirve solo para no auto-reanudar dentro de su ventana.
  HORARIO_COMIDA_INICIO:   "13:00",
  // Segunda tanda: pausa lo que arrancó DESPUÉS de la primera (el que cerró su
  // carro a las 12:52 y el despacho le dio otro que empezó a correr).
  HORARIO_COMIDA_SEGUNDA:  "13:05",
  HORARIO_COMIDA_FIN:      "14:00",
  // La cena, igual que el almuerzo: dos tandas y reanudación. Solo vuelve a
  // correr lo de quien está en hora extra; el que se fue a las 16:30 sin marcar
  // queda pausado como una salida (lib/pausa-masiva.js · pausaCena_).
  HORARIO_CENA_INICIO:     "19:20",
  HORARIO_CENA_SEGUNDA:    "19:35",
  HORARIO_CENA_FIN:        "20:30",
  // El sábado el turno acaba a media mañana: a esta hora se pausa todo lo que
  // corra (menos a quien tiene hora extra anotada), como el cierre de las 05:00.
  SABADO_FIN_TURNO:        "11:30",

  // ── Mensaje de producción por WhatsApp (lib/wsp-produccion.js) ──
  // Al cerrar cada corte sale al grupo la tarjeta del corte. Sin grupo no
  // sale nada. "Solo hoy" (fecha + horas) reemplaza la lista esa jornada:
  // es para el día que hay horas extra; al siguiente vuelve la de siempre.
  WSP_PROD_GRUPO:     "",
  // Fin de cada corte del LIVE en el turno normal. Con horas extra, "solo
  // hoy" agrega 19:30, 23:00…
  // El último es 16:20 y no 16:30: deja 10 min para la reunión de cierre.
  WSP_PROD_HORAS:     "10:30,13:00,16:20",
  // Sábado: último corte (el turno acaba a las 11:30, SABADO_FIN_TURNO).
  WSP_PROD_SABADO_CIERRE: "11:20",
  // Columnas de la tabla: WSP_PROD_TRAMOS si se pone; si no, los cortes
  // del LIVE (LIVE_CORTES), que es como el taller lee el día.
  WSP_PROD_TRAMOS: "",
  // Tapar meta, esperado, proyección y mes contra la meta en el grupo
  // (lo leen los técnicos). "1" los enseña.
  WSP_PROD_MOSTRAR_META: "0",
  WSP_PROD_HOY_FECHA: "",
  WSP_PROD_HOY_HORAS: "",
  HORARIO_DESCANSO_INICIO: "16:30",
  HORARIO_DESCANSO_FIN:    "07:00",
  // Interruptor del disparo automático por horario. "0" lo apaga sin redeploy
  // y deja los horarios sirviendo solo para no auto-reanudar (lo de antes).
  PAUSA_AUTO_HORARIO:      "1",

  // ── Estimado de lo que le falta a un carro en su plaza (lib/eta-carro.js) ──
  // Días de historia con los que se mide cuánto tarda cada trabajo. 45 son
  // ~1000 mitades cerradas: suficiente para tener mediana propia de los modelos
  // que el taller hace a diario, y corto para que una mejora de ritmo entre en
  // la cuenta en semanas y no en meses.
  ETA_HIST_DIAS: 45,

  // ── Tiempos objetivo por tipo de trabajo (minutos, editables en Admin) ──
  TARGET_CONVERSION_MIN: 180,  // conversión (motor/tanque): 3 h
  TARGET_CALIDAD_MIN:     50,  // inspección de calidad
  TARGET_RAMAL_MIN:       40,  // armado de ramal

  // ── Polling del frontend (ms) — heartbeat de respaldo cuando no hay SSE ──
  // Bucles de la vista de trabajo (técnico y calidad). Vivían hardcodeados en
  // core/loops.js con setInterval crudo, fuera del poll adaptativo: no se
  // pausaban en segundo plano ni se podían tocar sin redeploy, justo lo que
  // core/poll.js existe para resolver.
  POLL_TEC_SYNC_MS:        60_000,   // técnico/calidad: refresco de "mis activas"
  // Estado del VIN escrito. Estaba en 8 s porque era el único poll del sistema
  // al que el SSE no despertaba: sin empujón, su única frescura era el latido.
  // Ahora entra por TOPIC_TO_POLLS (topics asignaciones y work_orders), así que
  // el cambio se ve al instante y esto vuelve a ser respaldo. A 8 s eran 450
  // peticiones por hora y por celular con la vista abierta — el mayor productor
  // de LÍNEAS DE LOG del sistema, que es cuota aparte del egress: a Supabase le
  // da igual que la respuesta pese 200 bytes, cada petición deja su línea.
  POLL_TEC_ESTADO_MS:      30_000,   // técnico/calidad: estado del VIN escrito

  // Los dos de abajo son el latido de la espera de ramal. Los 15 s vienen de
  // cuando no existía el SSE; hoy el topic "ramal" los despierta en cuanto el
  // ramalero mueve la cola, y 15 s solo servían para repetir 240 veces por hora
  // que nada había cambiado.
  POLL_RAMAL_LISTO_MS:     90_000,   // técnico: ¿mi ramal está listo?
  POLL_COLA_POSICION_MS:   90_000,   // técnico: posición en cola de ramal
  POLL_PAIR_SUGGEST_MS:    90_000,   // técnico: sugerencia ML de pareja
  POLL_COLA_BADGE_MS:     180_000,   // técnico: badge contador de cola
  POLL_VIN_READY_MS:      120_000,   // técnico: notificación de VIN disponible
  // Movilizador: 5 min, no 30 s. Su vista es la más cara del sistema (varias
  // consultas grandes por ciclo) y a 30 s se comía sola el egress del plan
  // Supabase — ~770 MB por turno y por pantalla abierta. No pierde reactividad:
  // el SSE dispara pollNow ante cualquier cambio real y la vista tiene botón
  // "↻ Actualizar". Este intervalo es solo el heartbeat de respaldo.
  // El movilizador se refresca por SSE (topics movilizador/work_orders/zonas) y
  // al entrar a la vista. Este latido solo cubre lo que cambia SIN pasar por
  // este servidor, que hoy es obtenervin.js: escribe numero_ot, la lista diaria
  // y movilizador_traslados con PATCH/POST directos a Supabase, así que no
  // emite evento y nadie despierta la vista. Aun así no necesita ser corto: a
  // 300 s cada dispositivo pagaba una lectura fría de ~210 KB dos veces por
  // hora sin que hubiera cambiado nada.
  POLL_MOVILIZADOR_MS:    600_000,   // movilizador: latido de respaldo
  // movilizador: re-validar VINs sin OT. Era lo único que traía el #OT que
  // pone Apps Script; ahora lo despierta el topic "work_orders" que llega por
  // Realtime, y esto queda de respaldo.
  POLL_OT_RECHECK_MS:   1_800_000,
  POLL_SUP_LIVE_MS:       300_000,   // supervisor: vista live
  POLL_SUP_OT_CONTROL_MS: 180_000,   // supervisor: consola de OTs en vivo
  POLL_ZONAS_MAPA_MS:     180_000,   // mapa de zonas: auto-refresh
  POLL_RAMALERO_SOL_MS:   180_000,   // ramalero: cola de solicitudes (respaldo del SSE)
  // Panel de ramales (lotes, reparto, arqueo). El SSE "ramales" lo refresca
  // al instante; esto es solo el heartbeat por si el stream se cayó.
  POLL_RAMALES_MS:        120_000,

  // Pantallas que quedan ENCENDIDAS: la TV del taller y la consola de despacho.
  // Estaban hardcodeadas en 10 s y 15 s dentro de su propio HTML, y son las que
  // más egress consumían del sistema — la TV sola, 360 MB al día, el plan
  // entero cada tres días. Ninguna de las dos pierde reactividad al subirlas:
  // ambas están suscritas al SSE y se refrescan al instante ante un cambio
  // real; este intervalo es solo el latido por si el stream se cayó.
  // La TV es el único cliente que NUNCA duerme: core/poll.js pausa los polls
  // con document.hidden y una pantalla de taller está siempre visible. A 60 s
  // son 1 440 peticiones diarias garantizadas por pantalla, pase lo que pase en
  // el taller. Mismo argumento que la consola de despacho de abajo.
  POLL_TV_MS:             300_000,   // pantalla del taller (/tv)
  // Consola de despacho: 5 min, no 30 s. Su payload es de los más caros del
  // sistema (58 KB por pasada) y estaba igualado a SRV_CACHE_PANEL_MS, así que
  // cada ciclo llegaba justo al caducar el cache y ninguno lo aprovechaba: 58 KB
  // cada 30 s durante todo el día que la consola quedaba abierta, ~163 MB
  // diarios de una sola pantalla. Como la TV, está suscrita al SSE y se refresca
  // al instante ante cualquier cambio real; esto es solo el latido de respaldo.
  POLL_DESPACHO_ADMIN_MS: 300_000,   // consola de despacho (supervisor/admin)

  // ── Despacho dirigido (módulo nuevo — inerte mientras DESPACHO_MODO=OFF) ──
  DESPACHO_MODO:             "OFF",    // OFF | SOMBRA | REAL
  DESPACHO_JORNADA_INICIO:   "06:00",  // corte de jornada (debe calzar con lib/despacho.js)
  DESPACHO_TURNO_INICIO:     "07:00",  // desde aquí se reparte trabajo
  // Puede ser MENOR que el inicio: el turno cruza medianoche (07:00 → 01:00).
  // Toda comparación contra esta ventana va por enTurno_/duracionTurno_.
  DESPACHO_TURNO_FIN:        "01:00",  // fin del turno productivo (base del ritmo)
  DESPACHO_JORNADA_FIN:      "05:00",
  DESPACHO_VARADO_MIN:       240,      // minutos en zona sin terminar → alerta
  // ⚠️ NO IMPLEMENTADO — ningún código lee esta clave todavía.
  //
  // La idea es: un carro asignado que su técnico no arranca en N minutos vuelve
  // a la cola. Hoy NO ocurre: el carro queda bloqueado a su nombre toda la
  // jornada y nadie se entera. Se deja escrito porque el comportamiento sigue
  // siendo deseable, pero quitarle el carro a alguien es una decisión de piso
  // que aún no se ha tomado (revisado 2026-09-05).
  //
  // Mientras diga esto, el número es documentación, no configuración. Si
  // alguien lo implementa, que borre este aviso.
  DESPACHO_INICIO_MAX_MIN:   20,       // asignado sin arrancar → vuelve a la cola
  DESPACHO_QR_VENTANA_SEG:   300,      // vida de cada token del QR rotativo (5 min)
  // QR fijo: el código deja de rotar y el mismo papel impreso vale todo el día.
  // Es un permiso temporal para el taller que todavía no tiene la TV montada —
  // sin pantalla, el técnico no tiene dónde ver un código que cambia, y a media
  // tarde intenta marcar su salida con la foto de la mañana y le rebota.
  // Contrapartida: un papel se fotografía y se manda por WhatsApp, así que la
  // marca deja de probar que estuvo en el taller. Volver a "0" al montar la TV.
  DESPACHO_QR_ESTATICO:      "0",      // 1 = QR fijo (sin TV) · 0 = rotativo
  DESPACHO_TTL_PROPUESTA_MIN: 10,      // espera de confirmación antes de EXPIRAR
  DESPACHO_INTERVALO_SEG:    60,       // cada cuánto corre el motor
  DESPACHO_ESPERA_TOPE_MIN:  30,       // espera con la que la prioridad ya es máxima

  // Cuánto puede una dupla PENDIENTE dejar a sus dos técnicos fuera del reparto.
  //
  // Mientras el compañero no acepta, ninguno de los dos recibe carro: si el
  // motor le diera uno al que propuso, la dupla nacería con un miembro ya
  // ocupado y el emparejamiento sería mentira desde el primer minuto.
  //
  // Pero ese bloqueo TIENE que caducar. Una invitación que nadie contesta
  // —el compañero dejó el celular en el casillero— congelaría a dos técnicos
  // la jornada entera, en silencio, que es exactamente la familia de bugs que
  // ya nos costó a LUIS URIBE. Al vencer, la dupla se disuelve sola y los dos
  // vuelven a la cola.
  // ⚠️ Solo aplica a filas PENDIENTE que quedaron vivas de antes: desde que la
  // invitación nace ACTIVA (POST /dupla/proponer) ya no se crea ninguna. Se
  // mantiene el barrido para que una propuesta a medio camino en el momento del
  // deploy no se quede bloqueando a sus dos técnicos para siempre.
  DESPACHO_TTL_DUPLA_MIN:    10,

  // Cuánto hay que esperar para volver a invitar a QUIEN ACABA DE DESHACER esa
  // misma dupla. La invitación ya no se confirma —se deshace—, y sin este freno
  // "volver a invitar" es un botón: el que dijo que no se lo encuentra encima
  // otra vez a los treinta segundos, y la pantalla del taller se convierte en
  // una discusión. "0" lo apaga.
  DESPACHO_COOLDOWN_DUPLA_MIN: 15,

  // Dupla automática del carro extra: pasada META_CARROS_TEC, el que queda
  // libre entra al carro del compañero de su rol que ya está en el suyo, en vez
  // de abrir uno propio. La OT y el crédito quedan a nombre del que lo abrió;
  // al cerrarlo la dupla se deshace sola y cada uno sigue por su cuenta. Vale
  // UNA vez por técnico y por jornada. "0" la apaga sin redeploy.
  DESPACHO_DUPLA_AUTO:       "1",

  // Quiénes tienen el botón de "avanzar siguiente carro" SIN estar en dupla.
  // "*" = todos los técnicos · o lista de user_id separados por coma.
  //
  // Es un permiso NOMINAL: nació para Cahuana, que trabaja con ayudantes que no
  // marcan asistencia y por tanto no pueden formar dupla en el sistema pero sí
  // adelantan carros con él. Sin la excepción tenía que elegir entre mentirle
  // al sistema (emparejarse con alguien que no está) o perder la ventaja de
  // tener ayuda. Junior Alvarado se sumó por lo mismo (2026-08-20).
  //
  // Estuvo abierto a todo el taller con "*" durante el desorden (2026-08-17),
  // y se volvió a cerrar al pasar (2026-08-18). Se abre así de nuevo cuando
  // haga falta, y desde app_config toma efecto sin redeploy. Cerrado por
  // defecto a propósito: el reparto lo hace el motor, y un taller entero
  // sirviéndose carros a mano es exactamente lo que el modelo de unidades
  // existe para evitar.
  //
  // La lista se edita en Admin → Configuración → Despacho dirigido, marcando
  // técnicos por nombre (2026-08-25). Hasta entonces había que entrar a
  // Supabase a pegar UUIDs a mano, que es como se sumó a Junior: mal sitio
  // para una decisión que se toma en piso y a media jornada.
  DESPACHO_AVANCE_SOLO:      "",
  // ¿El motor solo reparte carros de la lista diaria?
  //
  // Apagado (por decisión de operaciones, 2026-08-14): un carro estacionado en
  // zona es trabajo real, esté o no en la lista, y la lista se queda corta a
  // media jornada. Con esto en 1 pasaba lo que dejó a PIERO SANCHEZ parado con
  // tres zonas libres delante: las tres estaban fuera de la lista.
  // Ponerlo en "1" vuelve al comportamiento anterior sin tocar código.
  DESPACHO_EXIGE_LISTA_DIARIA: "0",
  // Importancia relativa de cada criterio del reparto. NO tienen que sumar 100:
  // el motor los normaliza, así que valen como proporción entre ellos.
  DESPACHO_PESO_ESPERA:         30,
  DESPACHO_PESO_COMPATIBILIDAD: 30,
  DESPACHO_PESO_FAMILIARIDAD:   25,
  DESPACHO_PESO_CERCANIA:       15,

  // ── Movilizador ──
  // Ventana MÓVIL de la vista del movilizador, en días hacia atrás desde hoy
  // (hora Perú). Sustituye a la fecha de corte fija, que envejecía sola: quedó
  // cuatro meses atrás y las listas llegaron a las 1000 filas del tope de
  // PostgREST — truncadas en silencio y descargadas enteras en cada refresco.
  //
  // Ponerlo en 0 vuelve al corte fijo de FECHA_CORTE_MOVILIZADOR (que sigue en
  // app_config y sirve de escape para una revisión histórica puntual).
  MOV_VENTANA_DIAS: 20,

  // Ventana de movilizador_traslados, en días. Más ancha que MOV_VENTANA_DIAS
  // porque el registro de ingreso ocurre ANTES de la conversión: un carro puede
  // esperar turno semanas y tiene que seguir viéndose en Ingreso.
  //
  // El 30 sale de mirar la tabla, no del aire: al fijarlo, las 105 entradas
  // vivas se repartían en 78 de ≤14 días, NINGUNA entre 15 y 21, y 27 de ≥22.
  // Ese hueco es la espera real máxima de un carro en el patio; 30 la dobla y
  // aun así deja fuera todo lo de más de un mes, que era justo lo que ensuciaba
  // la pantalla. Lo que cae fuera no se pierde: vuelve en `olvidados`.
  MOV_VENTANA_TRASLADOS_DIAS: 30,

  // ── Servidor ──
  SRV_POLL_CACHE_TTL_MS:  10_000,    // micro-cache de endpoints de polling (ramal)
  // Cache de los endpoints CAROS (/movilizador/status, /movilizador/pendientes,
  // /ots/vivas). Puede ser largo porque NO es el mecanismo de frescura: toda
  // mutación pasa por emitEvent_ y borra la entrada del topic al instante
  // (lib/poll-cache.js). Este TTL solo cubre lo que cambia sin pasar por este
  // servidor — escrituras desde Apps Script o edición manual en Supabase.
  //
  // Tiene que ser >= al POLL_ más largo que lo usa (600s, el del movilizador).
  // Si fuera menor, cada pantalla vencería el cache justo antes de su propio
  // ciclo y ninguna se serviría de otra: el ahorro entre dispositivos —el
  // motivo de existir del cache— desaparecería.
  SRV_CACHE_PESADO_MS:   600_000,

  // TTL de los caches que dependen de lo que escribe Apps Script, MIENTRAS el
  // servidor está suscrito a Realtime (lib/realtime.js): ahí el cambio llega
  // solo y el TTL es apenas una red de seguridad. Si Realtime se cae, esos
  // caches vuelven solos a su TTL normal.
  SRV_CACHE_REALTIME_MS: 1_800_000,

  // Cache de las vistas SIEMPRE ABIERTAS: la pantalla del taller y la consola
  // de despacho. No caen en SRV_CACHE_PESADO_MS porque su ciclo es de segundos,
  // no de minutos, y un TTL de 5 min haría que un cambio hecho desde Apps
  // Script tardara demasiado en verse en la pared del taller.
  //
  // Por qué existen: la TV pedía /despacho/tv + /zonas cada 10 s SIN cache —
  // 41.7 KB de Supabase por ciclo, 8.640 ciclos al día = 360 MB diarios de una
  // sola pantalla encendida, que era el egress entero del plan cada tres días.
  // El SSE sigue invalidando ante cualquier cambio real, así que la pared no
  // se ve más lenta: solo deja de repreguntar lo que no cambió.
  // Regla que se incumplía aquí: el TTL tiene que ser >= al POLL_ que lo usa. Si
  // es menor —o igual, que en la práctica es lo mismo— cada pantalla vence el
  // cache justo antes de su propio ciclo, nunca acierta y ninguna se sirve de
  // otra: el ahorro entre dispositivos, que es el motivo de existir del cache,
  // desaparece. El panel estaba en 30 s con un poll de 30 s y pagaba entero cada
  // ciclo.
  // Hasta qué antigüedad mira el mapa de zonas una OT de conversión abierta.
  //
  // La consulta no tenía tope y eso la hacía crecer sola: una OT que nadie
  // cerró se queda "EN PROCESO" para siempre y su carro seguía apareciendo
  // en el mapa meses después (9BWBL6DF3TT394202, abierta en marzo, seguía
  // ahí en septiembre — y había 10 así). Encima la consulta lleva limit=200,
  // así que las zombis acaban desplazando a las reales.
  //
  // 30 días es holgado: la conversión de un carro se mide en horas, y las
  // que pasan de ahí no son trabajo pendiente, son OTs que hay que cerrar.
  // Ojo: esto las ESCONDE del mapa, no las arregla. Siguen abiertas en la
  // base y conviene cerrarlas.
  MAPA_VENTANA_DIAS:      30,

  // A quién le llega el push "carro listo para salida" (lib/aviso-listos.js),
  // separado por comas: Carlos y Elmer (movilizador).
  AVISO_LISTOS_EMAILS: "colonioc2@gmail.com,elmerpqei@gmail.com",

  SRV_CACHE_MAPA_MS:      60_000,    // GET /api/zonas (TV + mapa movilizador)
  SRV_CACHE_TV_MS:        60_000,    // GET /api/despacho/tv
  SRV_CACHE_PANEL_MS:    300_000,    // GET /api/despacho/panel (consola admin)

  // ── Límites de consulta ──
  // "Ver finalizados" del técnico. Sin ventana ni tope, esa lista bajaba el
  // historial COMPLETO del técnico directo desde el navegador a Supabase —
  // 360 filas y 219 KB para uno de los veteranos, y creciendo cada semana sin
  // que nada lo frene. Ningún técnico revisa carros de hace cuatro meses desde
  // el celular; para eso está el reporte del supervisor.
  // Vida del cache en memoria de la fila `usuarios` del propio técnico
  // (public/js/core/supabase-client.js). Cuatro funciones la releían por email
  // en cada ciclo —getEstadoTrabajo cada 8 s— para una fila que no cambia.
  // No es eterno porque el Admin puede cambiar una especialidad en caliente y
  // esa fila decide qué carros se le ofrecen al técnico.
  CACHE_USUARIO_MS:      600_000,    // 10 min

  LIM_FINALIZADOS_DIAS:      30,     // ventana hacia atrás de "mis finalizados"
  LIM_FINALIZADOS:          100,     // tope duro de filas de esa lista
  // Tope de esa misma lista cuando el que la pide ELIGE un rango de fechas
  // (el ramalero justificando su producción del mes). Ahí el rango ya acota,
  // y un mes de un ramalero son cientos de ramales: con el tope de 100 se le
  // cortaría la mitad sin avisar. No pasa de LIM_PAGINA_SUPABASE porque
  // PostgREST recortaría en silencio.
  LIM_FINALIZADOS_RANGO:   1000,

  // ── Ramales: filtro de fechas ──
  // Con qué rango abren el panel de RAMALES del supervisor y el historial del
  // ramalero: los últimos N días contando hoy. Es solo el punto de partida;
  // los dos tienen filtro y se puede pedir cualquier otro rango.
  RAMALES_RANGO_DIAS:          7,
  // El rango más largo que se deja pedir. Son unas pocas filas por día y
  // ramalero; tres meses se quedan holgados bajo las 1000 filas que PostgREST
  // devuelve como máximo, y pasado eso la cuenta saldría corta sin avisar.
  RAMALES_RANGO_MAX_DIAS:     93,

  // Ventana por defecto del reporte de incidencias cuando el supervisor no
  // elige fechas. Sin ella la consulta salía SIN filtro de fecha y devolvía la
  // tabla entera (756 KB y subiendo). El supervisor sigue pudiendo pedir
  // cualquier rango: esto solo acota el "abrir la pantalla y ver".
  LIM_INCIDENCIAS_DIAS:      90,

  LIM_ENTREGADOS_RECIENTES: 200,     // solicitudes ENTREGADO a listar
  LIM_ASG_RECIENTES:        2000,    // asignaciones recientes (rol_trabajo)
  LIM_STATS_SEMANA:         5000,    // asignaciones para stats semanales
  // PostgREST corta toda respuesta en db-max-rows (1000 en Supabase hosted) SIN avisar.
  // Cualquier consulta que pueda superarlo tiene que paginarse con estos dos valores.
  LIM_PAGINA_SUPABASE:      1000,    // tamaño de página al paginar por Range
  LIM_REPORTE_MAX_FILAS:    20_000,  // tope duro del reporte de supervisor
  LIM_VINS_POR_CONSULTA:    200,     // VINs por `in.(...)` para no reventar la URL
};

// ─── Cache del merge defaults+app_config ─────────────────────────────────────
let _merged = null;
let _mergedTs = 0;
// Re-lee app_config máx. 1 vez cada 5 min. Estaba en 60 s y era la petición
// más repetida del sistema (~1.100 al día), y cada una cuenta en la cuota de
// logs de Supabase. Los cambios propios no esperan: Admin y pausa-masiva
// llaman a invalidateConfigCache_() al escribir. Solo una edición a mano en
// el SQL editor tarda hasta 5 min en aplicar.
const MERGE_TTL_MS = 5 * 60_000;

/** Convierte el value (texto en app_config) al tipo del default */
function coerce_(key, value) {
  const def = CONFIG_DEFAULTS[key];
  if (typeof def === "number") {
    const n = Number(value);
    return Number.isFinite(n) ? n : def;
  }
  return value;
}

/**
 * getConfig_ — defaults + overrides de app_config (cacheado 5 min).
 * Nunca lanza: si Supabase falla devuelve los defaults.
 */
export async function getConfig_() {
  return conPausaDeHoy_(await leerConfig_());
}

/**
 * La parada manual del taller (PAUSA_GLOBAL_ACTIVA) vale solo en la jornada en
 * que se dio. Antes la bandera se quedaba en "1" hasta que alguien pulsara
 * "Reanudar todas": el supervisor que pausó ayer a las 16:30 encontraba hoy el
 * botón en "Reanudar" y tenía que reanudar para poder pausar (y, mientras, los
 * técnicos se quedaban sin la reanudación automática todo el día).
 * routes/admin.js anota la jornada en PAUSA_GLOBAL_JORNADA al pausar; una
 * bandera sin jornada es de antes de este cambio y se da por vencida.
 */
function conPausaDeHoy_(cfg) {
  if (String(cfg.PAUSA_GLOBAL_ACTIVA) !== "1") return cfg;
  if (cfg.PAUSA_GLOBAL_JORNADA && cfg.PAUSA_GLOBAL_JORNADA === jornadaPeru_(cfg.LIVE_JORNADA_INICIO)) return cfg;
  return { ...cfg, PAUSA_GLOBAL_ACTIVA: "0" };
}

async function leerConfig_() {
  const now = Date.now();
  if (_merged && (now - _mergedTs) < MERGE_TTL_MS) return _merged;
  const out = { ...CONFIG_DEFAULTS };
  try {
    const resp = await fetch(
      `${process.env.SUPABASE_URL}/rest/v1/app_config?select=key,value`,
      { method: "GET", headers: supabaseHeaders_() },
    );
    if (resp.ok) {
      for (const r of await resp.json()) {
        if (r.key) out[r.key] = coerce_(r.key, r.value);
      }
    }
  } catch { /* sin Supabase → defaults */ }
  _merged = out;
  _mergedTs = now;
  return out;
}

/** Invalidar tras un POST /api/admin/config para que el cambio aplique ya */
export function invalidateConfigCache_() {
  _merged = null;
  _mergedTs = 0;
}
