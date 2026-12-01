// =========================
// public/js/core/xlsx-leer.js
// Lee la PRIMERA hoja de un .xlsx en el navegador y la devuelve como filas de
// texto. Sin dependencias: un .xlsx es un zip de XML; el zip se recorre a
// mano y se descomprime con DecompressionStream("deflate-raw") (Chrome 103+,
// Safari 16.4+, Firefox 113+). Solo lo necesario para listas simples
// (Admin → Robot SIMAX): valores, no formatos ni fórmulas.
//
// Las fechas llegan como número de serie de Excel (46357.35…): quien lee la
// fila las convierte (lib/simax-lista.js → normalizarFechaSimax_ ya lo hace).
// =========================

const dv_ = (buf) => new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

function entradasZip_(buf) {
  const v = dv_(buf);
  // Fin del directorio central: firma 0x06054b50 en los últimos ~64 KB.
  let fin = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { fin = i; break; }
  }
  if (fin < 0) throw new Error("El archivo no es un .xlsx válido.");
  const total = v.getUint16(fin + 10, true);
  let p = v.getUint32(fin + 16, true);
  const dec = new TextDecoder();
  const out = new Map();
  for (let k = 0; k < total; k++) {
    if (v.getUint32(p, true) !== 0x02014b50) break;
    const metodo = v.getUint16(p + 10, true);
    const tam = v.getUint32(p + 20, true);
    const nLen = v.getUint16(p + 28, true), xLen = v.getUint16(p + 30, true), cLen = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    const nombre = dec.decode(buf.subarray(p + 46, p + 46 + nLen));
    out.set(nombre, { metodo, tam, local });
    p += 46 + nLen + xLen + cLen;
  }
  return out;
}

async function leerEntrada_(buf, e) {
  const v = dv_(buf);
  const ini = e.local + 30 + v.getUint16(e.local + 26, true) + v.getUint16(e.local + 28, true);
  const datos = buf.subarray(ini, ini + e.tam);
  if (e.metodo === 0) return new TextDecoder().decode(datos);
  if (e.metodo !== 8) throw new Error("El .xlsx usa una compresión que no se puede leer aquí.");
  if (typeof DecompressionStream === "undefined") throw new Error("Este navegador no puede abrir .xlsx: copia las columnas en Excel y pégalas.");
  const s = new Blob([datos]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return await new Response(s).text();
}

const colNum_ = (ref) => {
  const letras = String(ref || "").replace(/\d+/g, "");
  let n = 0;
  for (const c of letras) n = n * 26 + (c.charCodeAt(0) - 64);
  return n - 1;
};

/** @returns {Promise<string[][]>} filas de la primera hoja, celdas como texto */
export async function leerXlsx_(archivo) {
  const buf = new Uint8Array(await archivo.arrayBuffer());
  const zip = entradasZip_(buf);
  const xml = (t) => new DOMParser().parseFromString(t, "application/xml");

  // La primera hoja según el libro (no siempre se llama sheet1.xml).
  let ruta = "xl/worksheets/sheet1.xml";
  try {
    const libro = xml(await leerEntrada_(buf, zip.get("xl/workbook.xml")));
    const rels = xml(await leerEntrada_(buf, zip.get("xl/_rels/workbook.xml.rels")));
    const hoja = libro.getElementsByTagName("sheet")[0];
    const rid = hoja?.getAttribute("r:id") || hoja?.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id");
    const rel = [...rels.getElementsByTagName("Relationship")].find(r => r.getAttribute("Id") === rid);
    const destino = rel?.getAttribute("Target");
    if (destino) ruta = destino.startsWith("/") ? destino.slice(1) : `xl/${destino.replace(/^\.\//, "")}`;
  } catch { /* se usa sheet1.xml */ }
  if (!zip.has(ruta)) ruta = [...zip.keys()].filter(k => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort()[0];
  if (!ruta) throw new Error("El .xlsx no tiene hojas.");

  const compartidos = [];
  if (zip.has("xl/sharedStrings.xml")) {
    const ss = xml(await leerEntrada_(buf, zip.get("xl/sharedStrings.xml")));
    for (const si of ss.getElementsByTagName("si")) {
      compartidos.push([...si.getElementsByTagName("t")].map(t => t.textContent).join(""));
    }
  }

  const hoja = xml(await leerEntrada_(buf, zip.get(ruta)));
  const filas = [];
  for (const row of hoja.getElementsByTagName("row")) {
    const fila = [];
    let siguiente = 0;
    for (const c of row.getElementsByTagName("c")) {
      const i = c.getAttribute("r") ? colNum_(c.getAttribute("r")) : siguiente;
      siguiente = i + 1;
      const t = c.getAttribute("t");
      const val = c.getElementsByTagName("v")[0]?.textContent ?? "";
      let texto;
      if (t === "s") texto = compartidos[Number(val)] ?? "";
      else if (t === "inlineStr") texto = [...c.getElementsByTagName("t")].map(x => x.textContent).join("");
      else texto = val;
      fila[i] = texto;
    }
    filas.push(Array.from(fila, x => x ?? ""));
  }
  return filas;
}
