class XmlParseError extends Error {
  constructor(message) {
    super(message);
    this.name = "XmlParseError";
  }
}

function escapeXml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function unescapeXml(str) {
  return String(str).replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (full, entity) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        if (entity.startsWith("#x")) {
          const code = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(code) ? String.fromCodePoint(code) : full;
        }
        if (entity.startsWith("#")) {
          const code = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(code) ? String.fromCodePoint(code) : full;
        }
        return full;
      }
    }
  });
}

function splitQualifiedName(name) {
  const idx = name.indexOf(":");
  if (idx === -1) {
    return { prefix: "", localName: name };
  }
  return {
    prefix: name.slice(0, idx),
    localName: name.slice(idx + 1),
  };
}

function parseAttributes(rawAttrStr) {
  const attrs = {};
  let i = 0;
  const len = rawAttrStr.length;

  while (i < len) {
    while (i < len && /\s/.test(rawAttrStr[i])) i++;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && /[A-Za-z0-9_.:-]/.test(rawAttrStr[i])) i++;
    const name = rawAttrStr.slice(nameStart, i);
    if (!name) {
      throw new XmlParseError(`Invalid attribute near: ${rawAttrStr.slice(i, i + 20)}`);
    }

    while (i < len && /\s/.test(rawAttrStr[i])) i++;
    if (rawAttrStr[i] !== "=") {
      throw new XmlParseError(`Expected '=' after attribute '${name}'`);
    }
    i++;

    while (i < len && /\s/.test(rawAttrStr[i])) i++;
    const quote = rawAttrStr[i];
    if (quote !== '"' && quote !== "'") {
      throw new XmlParseError(`Expected quoted value for attribute '${name}'`);
    }
    i++;

    const valStart = i;
    while (i < len && rawAttrStr[i] !== quote) i++;
    if (i >= len) {
      throw new XmlParseError(`Unterminated attribute '${name}'`);
    }
    const rawVal = rawAttrStr.slice(valStart, i);
    i++;

    if (i < len && !/\s/.test(rawAttrStr[i])) {
      throw new XmlParseError(`Missing whitespace after attribute '${name}'`);
    }

    attrs[name] = unescapeXml(rawVal);
  }

  return attrs;
}

function findTagEnd(src, startIdx) {
  let quote = null;
  for (let i = startIdx; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "<") {
      throw new XmlParseError(`Unexpected '<' inside tag near offset ${i}`);
    }
    if (ch === ">") {
      return i;
    }
  }
  throw new XmlParseError("Unclosed XML tag before end of document");
}

function parseXml(xmlString) {
  if (typeof xmlString !== "string") {
    throw new XmlParseError("XML input must be a string");
  }
  let src = xmlString.replace(/^\uFEFF/, "").trim();
  if (!src) {
    throw new XmlParseError("Empty XML document");
  }

  const stack = [];
  let root = null;
  let pos = 0;

  while (pos < src.length) {
    const lt = src.indexOf("<", pos);
    if (lt === -1) {
      const trailing = src.slice(pos);
      if (trailing.trim()) {
        throw new XmlParseError("Unexpected text after root XML element");
      }
      break;
    }

    if (lt > pos) {
      const rawText = src.slice(pos, lt);
      if (stack.length > 0) {
        stack[stack.length - 1].text += unescapeXml(rawText);
      } else if (rawText.trim()) {
        throw new XmlParseError("Unexpected text outside root XML element");
      }
    }

    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      if (end === -1) {
        throw new XmlParseError("Unterminated XML comment");
      }
      pos = end + 3;
      continue;
    }

    if (src.startsWith("<?", lt)) {
      const end = src.indexOf("?>", lt + 2);
      if (end === -1) {
        throw new XmlParseError("Unterminated XML processing instruction");
      }
      pos = end + 2;
      continue;
    }

    if (src.startsWith("<![CDATA[", lt)) {
      const end = src.indexOf("]]>", lt + 9);
      if (end === -1) {
        throw new XmlParseError("Unterminated CDATA section");
      }
      if (stack.length === 0) {
        throw new XmlParseError("CDATA section outside root XML element");
      }
      stack[stack.length - 1].text += src.slice(lt + 9, end);
      pos = end + 3;
      continue;
    }

    if (src.startsWith("<!", lt)) {
      throw new XmlParseError("Unsupported XML declaration/DOCTYPE construct");
    }

    const gt = findTagEnd(src, lt + 1);
    const inside = src.slice(lt + 1, gt).trim();
    if (!inside) {
      throw new XmlParseError("Empty XML tag '<>'");
    }

    if (inside.startsWith("/")) {
      const closeName = inside.slice(1).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(closeName)) {
        throw new XmlParseError(`Invalid closing tag '</${closeName}>'`);
      }
      if (stack.length === 0) {
        throw new XmlParseError(`Unexpected closing tag '</${closeName}>'`);
      }
      const popped = stack.pop();
      if (popped.tag !== closeName) {
        throw new XmlParseError(
          `Mismatched closing tag '</${closeName}>', expected '</${popped.tag}>'`
        );
      }
      popped.text = popped.text.trim();
      pos = gt + 1;
      continue;
    }

    const selfClosing = inside.endsWith("/");
    const tagContent = selfClosing ? inside.slice(0, -1).trim() : inside;
    const match = tagContent.match(/^([A-Za-z_][A-Za-z0-9_.:-]*)([\s\S]*)$/);
    if (!match) {
      throw new XmlParseError(`Malformed opening XML tag '<${inside}>'`);
    }

    const tag = match[1];
    const attrStr = match[2] || "";
    if (attrStr && !/^\s/.test(attrStr)) {
      throw new XmlParseError(`Malformed XML tag name near '<${tag}${attrStr.slice(0, 10)}>'`);
    }

    const attrs = parseAttributes(attrStr);
    const { prefix, localName } = splitQualifiedName(tag);
    const node = {
      tag,
      prefix,
      localName,
      attrs,
      children: [],
      text: "",
    };

    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node);
    } else {
      if (root !== null) {
        throw new XmlParseError(`Multiple root XML elements found ('${root.tag}' and '${tag}')`);
      }
      root = node;
    }

    if (!selfClosing) {
      stack.push(node);
    }
    pos = gt + 1;
  }

  if (stack.length > 0) {
    throw new XmlParseError(`Unclosed XML tag '<${stack[stack.length - 1].tag}>'`);
  }
  if (!root) {
    throw new XmlParseError("No root XML element found");
  }
  return root;
}

function findFirstByLocalName(node, localName) {
  if (!node) return null;
  if (node.localName === localName) return node;
  for (const child of node.children || []) {
    const found = findFirstByLocalName(child, localName);
    if (found) return found;
  }
  return null;
}

function getChildText(node, localName) {
  const found = findFirstByLocalName(node, localName);
  if (!found) return null;
  const txt = (found.text || "").trim();
  return txt.length > 0 ? txt : null;
}

function buildXmlElement(tagName, obj, indent = 0) {
  const pad = "  ".repeat(indent);
  if (obj === null || obj === undefined) {
    return `${pad}<${tagName} />`;
  }
  if (typeof obj !== "object" || Array.isArray(obj)) {
    return `${pad}<${tagName}>${escapeXml(obj)}</${tagName}>`;
  }
  const entries = Object.entries(obj).filter(([, val]) => val !== undefined);
  if (entries.length === 0) {
    return `${pad}<${tagName} />`;
  }
  const inner = entries
    .map(([key, val]) => {
      if (Array.isArray(val)) {
        return val.map((item) => buildXmlElement(key, item, indent + 1)).join("\n");
      }
      return buildXmlElement(key, val, indent + 1);
    })
    .join("\n");
  return `${pad}<${tagName}>\n${inner}\n${pad}</${tagName}>`;
}

function wrapSoapEnvelope(bodyXml, namespaceUri = "http://ppllt.local/pricing") {
  const indentedBody = String(bodyXml || "")
    .split("\n")
    .map((line) => (line ? `    ${line}` : line))
    .join("\n");
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tns="${escapeXml(namespaceUri)}">`,
    `  <soap:Body>`,
    indentedBody,
    `  </soap:Body>`,
    `</soap:Envelope>`,
  ].join("\n");
}

function unwrapSoapBody(rootNode) {
  if (!rootNode) return null;
  if (rootNode.localName === "Envelope") {
    const body = (rootNode.children || []).find((c) => c.localName === "Body") ||
      findFirstByLocalName(rootNode, "Body");
    if (!body) {
      throw new XmlParseError("SOAP Envelope is missing soap:Body");
    }
    if (!body.children || body.children.length === 0) {
      throw new XmlParseError("SOAP Body is empty");
    }
    return body.children[0];
  }
  return rootNode;
}

module.exports = {
  XmlParseError,
  escapeXml,
  unescapeXml,
  parseXml,
  findFirstByLocalName,
  getChildText,
  buildXmlElement,
  wrapSoapEnvelope,
  unwrapSoapBody,
};
