// =========================
// public/js/templates/modals/hoja-cc-modal.js
// Template HTML: el inspector de calidad valida su hoja CONTROL FINAL antes
// de pedirla a la oficina.
//
// Misma interfaz que el informe del técnico (informe-ot-modal.js) y con sus
// estilos: arriba lo que el sistema ya sabe, de solo lectura; debajo las
// casillas. Lo que el modelo deja sin "ok" sale primero y sin marcar, que es
// lo que el inspector tiene que mirar; el resto va plegado y todo marcado.
// Las casillas dependen del modelo del carro, así que se pintan al abrir
// (views/conversion/modals/hoja-cc.js).
// =========================

export function hojaCcModal() {
  return `
    <!-- =========================
        MODAL HOJA DE CONTROL FINAL
        ========================= -->
    <div id="hccModal" class="modal" aria-hidden="true">
      <div class="modalBox">
        <div class="modalHead">
          <div class="modalTitle">Hoja de control final</div>
          <button id="hccClose" title="Cerrar">✕</button>
        </div>

        <div class="modalBody">
          <div class="iotCabecera" id="hccCabecera"></div>

          <!-- Lo que va arriba y abajo del papel. Por defecto hoy y quien
               cerró la calidad; se cambia al regularizar hojas atrasadas. -->
          <div class="iotGrid">
            <label class="iotCampo">
              <span>Fecha de la hoja</span>
              <input id="hccFecha" type="date">
            </label>
            <label class="iotCampo">
              <span>Técnico en la hoja</span>
              <select id="hccTecnico"></select>
            </label>
          </div>

          <div id="hccPuntos"></div>
          <div class="iotMsg" id="hccMsg"></div>

          <div class="iotEnvios">
            <button id="hccEnviar" type="button" class="btnInicio iotEnviar">
              Pedir a la oficina
              <small>la imprimen con las demás pendientes</small>
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- =========================
        BUSCADOR DE ABAJO: ELEGIR QUÉ HACER CON EL CARRO
        Dos caminos: la hoja CC para imprimir, o los datos del vehículo con
        el Registro de OT (el mismo de Registro → Registro de OT).
        ========================= -->
    <div id="hccOpcModal" class="modal" aria-hidden="true">
      <div class="modalBox">
        <div class="modalHead">
          <div class="modalTitle" id="hccOpcTitulo">Carro cerrado</div>
          <button id="hccOpcClose" title="Cerrar">✕</button>
        </div>

        <div class="modalBody">
          <div id="hccOpcMenu">
            <div class="iotEnvios" style="grid-template-columns:1fr;">
              <button id="hccOpcHoja" type="button" class="btnInicio iotEnviar">
                🖨 Hoja CC
                <small>marcar los puntos y pedirla a la oficina para imprimir</small>
              </button>
              <button id="hccOpcOt" type="button" class="btnInicio iotEnviar">
                📋 Datos del vehículo y OT
                <small>modelo, cliente, equipo asignado y N.º de OT</small>
              </button>
            </div>
          </div>
          <div id="hccOpcStage" style="display:none;"></div>
        </div>
      </div>
    </div>
  `;
}
