// Análisis léxico mínimo de SQL PostgreSQL y lista explícita de sentencias
// admitidas en baseline y migraciones (ADR-003 §2, corrección B-01).
//
// No es un analizador sintáctico completo: separa sentencias de nivel
// superior respetando comentarios (`--`, `/* */` anidados), cadenas ('…',
// E'…', U&'…', B'…', X'…'), identificadores entre comillas y cuerpos con
// dólar ($$…$$, $tag$…$tag$). Así, palabras como COMMIT dentro de cadenas,
// comentarios o cuerpos de funciones no se confunden con sentencias.
// Cualquier construcción no terminada o ambigua ABORTA (falla segura).
//
// La clasificación es por lista PERMITIDA: lo que no está listado se rechaza.

export class ErrorSql extends Error {}

const ID_INICIO = /[A-Za-z_\u0080-￿]/;
const ID_RESTO = /[A-Za-z0-9_$\u0080-￿]/;
const ETIQUETA_DOLAR = /\$([A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/y;

function lineaDe(sql, i) {
  let n = 1;
  for (let k = 0; k < i; k++) if (sql.charCodeAt(k) === 10) n++;
  return n;
}

function leerCadena(sql, i, conEscapes) {
  // i apunta a la comilla de apertura.
  let j = i + 1;
  let valor = "";
  for (;;) {
    if (j >= sql.length) throw new ErrorSql(`Cadena sin terminar (línea ${lineaDe(sql, i)}).`);
    const c = sql[j];
    if (conEscapes && c === "\\") {
      valor += sql.slice(j, j + 2);
      j += 2;
      continue;
    }
    if (c === "'") {
      if (sql[j + 1] === "'") {
        valor += "'";
        j += 2;
        continue;
      }
      return { fin: j + 1, valor };
    }
    valor += c;
    j++;
  }
}

/**
 * Divide el texto en sentencias de nivel superior.
 * Devuelve { sentencias: [{ texto, tokens, linea }], comentarios: [{ texto, linea }] }.
 * tokens: { tipo: 'palabra'|'ident'|'cadena'|'dolar'|'numero'|'param'|'simbolo', valor }.
 */
export function analizarSql(sql) {
  const sentencias = [];
  const comentarios = [];
  let tokens = [];
  let inicio = 0;
  let i = 0;
  const cerrar = (fin) => {
    if (tokens.length > 0) {
      sentencias.push({ texto: sql.slice(inicio, fin).trim(), tokens, linea: lineaDe(sql, inicio) });
    }
    tokens = [];
  };

  while (i < sql.length) {
    const c = sql[i];
    const s = sql[i + 1];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (tokens.length === 0) inicio = i;
    if (c === "-" && s === "-") {
      const fin = sql.indexOf("\n", i);
      const f = fin === -1 ? sql.length : fin;
      comentarios.push({ texto: sql.slice(i, f), linea: lineaDe(sql, i), enSentencia: tokens.length > 0 });
      i = f;
      continue;
    }
    if (c === "/" && s === "*") {
      let prof = 1;
      let j = i + 2;
      while (prof > 0) {
        if (j >= sql.length) throw new ErrorSql(`Comentario /* sin terminar (línea ${lineaDe(sql, i)}).`);
        if (sql[j] === "/" && sql[j + 1] === "*") {
          prof++;
          j += 2;
        } else if (sql[j] === "*" && sql[j + 1] === "/") {
          prof--;
          j += 2;
        } else j++;
      }
      comentarios.push({ texto: sql.slice(i, j), linea: lineaDe(sql, i), enSentencia: tokens.length > 0 });
      i = j;
      continue;
    }
    if (c === ";") {
      cerrar(i);
      i++;
      continue;
    }
    if (c === "\\") {
      throw new ErrorSql(`Metainstrucción o barra invertida fuera de cadena (línea ${lineaDe(sql, i)}).`);
    }
    if (c === "'") {
      const r = leerCadena(sql, i, false);
      tokens.push({ tipo: "cadena", valor: r.valor });
      i = r.fin;
      continue;
    }
    if (/[EeBbXxNn]/.test(c) && s === "'") {
      const r = leerCadena(sql, i + 1, c === "E" || c === "e");
      tokens.push({ tipo: "cadena", valor: r.valor });
      i = r.fin;
      continue;
    }
    if ((c === "U" || c === "u") && s === "&" && (sql[i + 2] === "'" || sql[i + 2] === '"')) {
      i += 2;
      continue; // la cadena o identificador se procesa en la siguiente vuelta
    }
    if (c === '"') {
      let j = i + 1;
      let valor = "";
      for (;;) {
        if (j >= sql.length) throw new ErrorSql(`Identificador entre comillas sin terminar (línea ${lineaDe(sql, i)}).`);
        if (sql[j] === '"') {
          if (sql[j + 1] === '"') {
            valor += '"';
            j += 2;
            continue;
          }
          break;
        }
        valor += sql[j++];
      }
      tokens.push({ tipo: "ident", valor });
      i = j + 1;
      continue;
    }
    if (c === "$") {
      if (/[0-9]/.test(s ?? "")) {
        let j = i + 1;
        while (/[0-9]/.test(sql[j] ?? "")) j++;
        tokens.push({ tipo: "param", valor: sql.slice(i, j) });
        i = j;
        continue;
      }
      ETIQUETA_DOLAR.lastIndex = i;
      const m = ETIQUETA_DOLAR.exec(sql);
      if (!m) throw new ErrorSql(`Símbolo $ no reconocido (línea ${lineaDe(sql, i)}).`);
      const etiqueta = m[0];
      const cierre = sql.indexOf(etiqueta, i + etiqueta.length);
      if (cierre === -1) throw new ErrorSql(`Cuerpo ${etiqueta} sin terminar (línea ${lineaDe(sql, i)}).`);
      tokens.push({ tipo: "dolar", valor: sql.slice(i + etiqueta.length, cierre), etiqueta });
      i = cierre + etiqueta.length;
      continue;
    }
    if (ID_INICIO.test(c)) {
      let j = i + 1;
      while (j < sql.length && ID_RESTO.test(sql[j])) j++;
      tokens.push({ tipo: "palabra", valor: sql.slice(i, j).toUpperCase() });
      i = j;
      continue;
    }
    if (/[0-9.]/.test(c) && /[0-9]/.test(c === "." ? s ?? "" : c)) {
      let j = i + 1;
      while (j < sql.length && /[0-9A-Za-z_.]/.test(sql[j])) j++;
      tokens.push({ tipo: "numero", valor: sql.slice(i, j) });
      i = j;
      continue;
    }
    tokens.push({ tipo: "simbolo", valor: c });
    i++;
  }
  cerrar(sql.length);
  return { sentencias, comentarios };
}

// --- Lista permitida -------------------------------------------------------

/** Tipos de objeto que pueden crearse, alterarse o eliminarse. */
const TIPOS_OBJETO = new Set([
  "TABLE", "INDEX", "VIEW", "MATERIALIZED", "SEQUENCE", "FUNCTION", "PROCEDURE",
  "TRIGGER", "SCHEMA", "EXTENSION", "TYPE", "DOMAIN", "POLICY",
]);
/** Modificadores admitidos entre CREATE y el tipo de objeto. */
const MODIFICADORES_CREATE = new Set(["OR", "REPLACE", "UNIQUE", "CONSTRAINT"]);
/** Parámetros de sesión que pg_dump emite y que pueden fijarse con SET. */
export const PARAMETROS_SET = new Set([
  "statement_timeout", "lock_timeout", "idle_in_transaction_session_timeout", "transaction_timeout",
  "client_encoding", "standard_conforming_strings", "check_function_bodies", "xmloption",
  "client_min_messages", "row_security", "default_tablespace", "default_table_access_method", "search_path",
]);
const CONTROL_TRANSACCION = new Set(["BEGIN", "START", "COMMIT", "END", "ROLLBACK", "ABORT", "SAVEPOINT", "RELEASE", "PREPARE"]);
/** Única forma de SELECT admitida (la emite pg_dump). */
const SELECT_PERMITIDO = "SELECT PG_CATALOG . SET_CONFIG ( 'search_path' , '' , FALSE )";

/** ¿Hay un AS fuera de paréntesis? (en CREATE TABLE indica CTAS). */
function asEnNivelSuperior(tokens) {
  let prof = 0;
  for (const t of tokens) {
    if (t.tipo === "simbolo" && t.valor === "(") prof++;
    else if (t.tipo === "simbolo" && t.valor === ")") prof--;
    else if (prof === 0 && t.tipo === "palabra" && t.valor === "AS") return true;
  }
  return false;
}

export function normalizar(tokens) {
  return tokens
    .map((t) => (t.tipo === "cadena" ? `'${t.valor}'` : t.tipo === "ident" ? `"${t.valor}"` : t.tipo === "dolar" ? "$…$" : t.valor))
    .join(" ");
}

/** Clasifica una sentencia; lanza ErrorSql si no está en la lista permitida. */
export function clasificarSentencia({ tokens, linea, texto }) {
  const palabras = tokens.map((t) => (t.tipo === "palabra" ? t.valor : null));
  const p0 = palabras[0];
  const rechazo = (motivo) => {
    throw new ErrorSql(`Sentencia no permitida (línea ${linea}): ${motivo} — «${texto.slice(0, 80)}»`);
  };
  if (!p0) rechazo("debe empezar por una palabra clave");
  if (CONTROL_TRANSACCION.has(p0)) rechazo(`${p0}: el control de transacción lo hace exclusivamente el ejecutor`);

  const tipoTras = (k) => {
    let j = k;
    while (MODIFICADORES_CREATE.has(palabras[j])) j++;
    const tipo = palabras[j];
    if (!TIPOS_OBJETO.has(tipo)) rechazo(`${p0} ${tipo ?? tokens[j]?.valor ?? ""}: tipo de objeto no admitido`);
    if (tipo === "MATERIALIZED" && palabras[j + 1] !== "VIEW") rechazo("MATERIALIZED sin VIEW");
    if (palabras[j + 1] === "CONCURRENTLY") rechazo("CONCURRENTLY no puede ejecutarse en una transacción");
    return tipo;
  };
  const tienePar = (a, b) => palabras.some((p, k) => p === a && palabras[k + 1] === b);

  switch (p0) {
    case "CREATE": {
      const tipo = tipoTras(1);
      // CREATE TABLE … AS (consulta) ejecuta y copia datos: no es DDL puro.
      if (tipo === "TABLE" && asEnNivelSuperior(tokens)) rechazo("CREATE TABLE … AS ejecuta una consulta (no permitido)");
      return { clase: "DDL", operacion: `CREATE ${tipo}` };
    }
    case "ALTER": {
      const tipo = tipoTras(1);
      if (tienePar("OWNER", "TO")) rechazo("OWNER TO: el baseline y las migraciones no fijan propietarios");
      return { clase: "DDL", operacion: `ALTER ${tipo}` };
    }
    case "DROP": {
      const tipo = tipoTras(1);
      return { clase: "DDL", operacion: `DROP ${tipo}` };
    }
    case "COMMENT":
      if (palabras[1] !== "ON") rechazo("COMMENT sin ON");
      return { clase: "DDL", operacion: "COMMENT ON" };
    case "SET": {
      let k = 1;
      if (palabras[1] === "LOCAL") k = 2;
      const parametro = tokens[k]?.tipo === "palabra" ? tokens[k].valor.toLowerCase() : null;
      if (!parametro || !PARAMETROS_SET.has(parametro)) rechazo(`SET ${tokens[k]?.valor ?? ""}: parámetro no admitido`);
      return { clase: "SESION", operacion: `SET ${parametro}` };
    }
    case "SELECT":
      if (normalizar(tokens) !== SELECT_PERMITIDO) rechazo("solo se admite SELECT pg_catalog.set_config('search_path', '', false)");
      return { clase: "SESION", operacion: "SELECT set_config" };
    default:
      return rechazo(`${p0} no está en la lista permitida (DDL CREATE/ALTER/DROP/COMMENT y SET de sesión)`);
  }
}

/** Analiza y valida un script completo. Devuelve las sentencias clasificadas. */
export function validarScript(sql, nombre = "script") {
  let analisis;
  try {
    analisis = analizarSql(sql);
  } catch (e) {
    throw new ErrorSql(`${nombre}: ${e.message}`);
  }
  return analisis.sentencias.map((s) => {
    try {
      return { ...s, ...clasificarSentencia(s) };
    } catch (e) {
      throw new ErrorSql(`${nombre}: ${e.message}`);
    }
  });
}
