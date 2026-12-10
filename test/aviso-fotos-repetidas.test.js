import { describe, it, expect, vi } from "vitest";

vi.mock("../r2-uploads.js", () => ({ r2GuardarJson_: vi.fn(), r2ListarJson_: vi.fn(async () => []) }));
vi.mock("../routes/whatsapp.js", () => ({ encolarFotoRepetida_: vi.fn() }));

const { notaRepetidas_ } = await import("../lib/aviso-fotos-repetidas.js");

describe("notaRepetidas_", () => {
  it("una foto: dice cuál y cómo leer el par, sin decir de dónde es la original", () => {
    const t = notaRepetidas_([{ etiqueta: "Scan del carro", grupo: "parametros" }]);
    expect(t).toBe([
      "Mandó una foto igual a otra ya subida, a pesar del aviso:",
      "• Scan del carro (parámetros)",
      "📷 En cada par: 1ª la que mandó · 2ª la original.",
    ].join("\n"));
  });

  it("más de 3: avisa que solo van 3 pares", () => {
    const c = (etiqueta, grupo = "soldadura") => ({ etiqueta, grupo });
    const t = notaRepetidas_([c("A"), c("B"), c("C"), c("D", "parametros")]);
    expect(t).toContain("Mandó 4 fotos iguales a otras ya subidas");
    expect(t).toContain("• D (parámetros)");
    expect(t).toContain("Van 3 de 4.");
  });
});
