import express from "express";
import path from "path";
import session from "express-session";
import Database from "better-sqlite3";
import dotenv from "dotenv";
import { fileURLToPath } from "url";
import expressLayouts from "express-ejs-layouts";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, "public")));
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));
app.use(expressLayouts);
app.set("layout", "layout");
app.use(
  session({
    secret: "dev-secret",
    resave: false,
    saveUninitialized: true
  })
);

const db = new Database(path.join(__dirname, "store.db"));
db.pragma("foreign_keys = ON");

function initDb() {
  db.prepare(`
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      sku TEXT NOT NULL UNIQUE,
      price_cents INTEGER NOT NULL CHECK(price_cents >= 0)
    );
  `).run();

  db.prepare(`
    CREATE TABLE IF NOT EXISTS stock (
      product_id INTEGER PRIMARY KEY,
      quantity INTEGER NOT NULL DEFAULT 0 CHECK(quantity >= 0),
      FOREIGN KEY(product_id) REFERENCES products(id) ON DELETE CASCADE
    );
  `).run();

  db.prepare(`
    CREATE TABLE IF NOT EXISTS purchases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      status TEXT NOT NULL DEFAULT 'CREATED' CHECK(status IN ('CREATED','CANCELED','COMPLETED')),
      total_cents INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `).run();

  db.prepare(`
    CREATE TABLE IF NOT EXISTS purchase_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      purchase_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      quantity INTEGER NOT NULL CHECK(quantity > 0),
      unit_price_cents INTEGER NOT NULL CHECK(unit_price_cents >= 0),
      FOREIGN KEY(purchase_id) REFERENCES purchases(id) ON DELETE CASCADE,
      FOREIGN KEY(product_id) REFERENCES products(id) ON DELETE RESTRICT
    );
  `).run();
}

function seedIfEmpty() {
  const count = db.prepare("SELECT COUNT(*) as c FROM products").get().c;
  if (count > 0) return;

  const sample = Array.from({ length: 10 }, (_, i) => ({
    name: `Product ${i + 1}`,
    sku: `SKU-${1000 + i}`,
    price_cents: 1000 * (i + 1)
  }));

  const insertProduct = db.prepare(
    "INSERT INTO products (name, sku, price_cents) VALUES (@name, @sku, @price_cents)"
  );
  const insertStock = db.prepare(
    "INSERT INTO stock (product_id, quantity) VALUES (?, ?)"
  );

  const tx = db.transaction(() => {
    for (const p of sample) {
      const info = insertProduct.run(p);
      insertStock.run(info.lastInsertRowid, 10);
    }
  });
  tx();
}

initDb();
seedIfEmpty();

function priceToText(cents) {
  const val = (cents / 100).toFixed(2);
  return `Rp ${Number(val).toLocaleString("id-ID")}`;
}

app.get("/", (req, res) => res.redirect("/purchases"));

app.get("/products", (req, res) => {
  const products = db
    .prepare(
      `SELECT p.id, p.name, p.sku, p.price_cents, COALESCE(s.quantity,0) as stock
       FROM products p
       LEFT JOIN stock s ON s.product_id = p.id
       ORDER BY p.id`
    )
    .all();
  res.render("products/index", { products, priceToText });
});

app.post("/products/:id/stock", (req, res) => {
  const id = Number(req.params.id);
  const delta = Number(req.body.delta ?? 0);
  if (!Number.isInteger(delta)) return res.status(400).send("Invalid number");

  const tx = db.transaction(() => {
    const row = db
      .prepare("SELECT quantity FROM stock WHERE product_id = ?")
      .get(id);
    if (!row) throw new Error("Product not found");

    const newQty = row.quantity + delta;
    if (newQty < 0) throw new Error("Stock cannot be negative");

    db.prepare("UPDATE stock SET quantity = ? WHERE product_id = ?").run(
      newQty,
      id
    );
  });

  try {
    tx();
    res.redirect("/products");
  } catch (e) {
    res.status(400).send(e.message);
  }
});

app.get("/purchases", (req, res) => {
  const purchases = db
    .prepare(
      `SELECT id, status, total_cents, created_at
       FROM purchases
       ORDER BY datetime(created_at) DESC`
    )
    .all();

  res.render("purchases/index", { purchases, priceToText });
});

app.get("/purchases/new", (req, res) => {
  const products = db
    .prepare(
      `SELECT p.id, p.name, p.price_cents, COALESCE(s.quantity,0) as stock
       FROM products p
       LEFT JOIN stock s ON s.product_id = p.id
       ORDER BY p.id`
    )
    .all();
  res.render("purchases/new", { products, priceToText });
});

app.post("/purchases", (req, res) => {
  const productId = Number(req.body.product_id);
  const qty = Number(req.body.quantity);

  if (!Number.isInteger(productId) || !Number.isInteger(qty) || qty <= 0) {
    return res.status(400).send("Invalid input");
  }

  const tx = db.transaction(() => {
    const product = db
      .prepare(
        `SELECT p.id, p.price_cents, COALESCE(s.quantity,0) as stock
         FROM products p
         LEFT JOIN stock s ON s.product_id = p.id
         WHERE p.id = ?`
      )
      .get(productId);

    if (!product) throw new Error("Product not found");
    if (product.stock < qty) throw new Error("Insufficient stock");

    const total = product.price_cents * qty;

    const info = db
      .prepare("INSERT INTO purchases (status, total_cents) VALUES ('CREATED', ?)")
      .run(total);

    const purchaseId = info.lastInsertRowid;
    db.prepare(
      `INSERT INTO purchase_items (purchase_id, product_id, quantity, unit_price_cents)
       VALUES (?, ?, ?, ?)`
    ).run(purchaseId, productId, qty, product.price_cents);

    db.prepare("UPDATE stock SET quantity = quantity - ? WHERE product_id = ?").run(
      qty,
      productId
    );

    return purchaseId;
  });

  try {
    tx();
    res.redirect("/purchases");
  } catch (e) {
    res.status(400).send(e.message);
  }
});

app.post("/purchases/:id/cancel", (req, res) => {
  const id = Number(req.params.id);
  const tx = db.transaction(() => {
    const purchase = db
      .prepare("SELECT id, status FROM purchases WHERE id = ?")
      .get(id);
    if (!purchase) throw new Error("Purchase not found");
    if (purchase.status === "CANCELED") throw new Error("Already canceled");

    const items = db
      .prepare(
        "SELECT product_id, quantity FROM purchase_items WHERE purchase_id = ?"
      )
      .all(id);

    for (const it of items) {
      db.prepare(
        "UPDATE stock SET quantity = quantity + ? WHERE product_id = ?"
      ).run(it.quantity, it.product_id);
    }

    db.prepare("UPDATE purchases SET status = 'CANCELED' WHERE id = ?").run(id);
  });

  try {
    tx();
    res.redirect("/purchases");
  } catch (e) {
    res.status(400).send(e.message);
  }
});

app.get("/chat", (req, res) => {
  if (!req.session.messages) {
    req.session.messages = [{ role: "system", content: "You are a helpful assistant." }];
  }
  const msgs = (req.session.messages || []).filter(m => m.role !== "system");
  res.render("chat/index", { messages: msgs });
});

app.post("/chat", async (req, res) => {
  const userText = req.body.message?.toString().trim();
  if (!userText) return res.redirect("/chat");

  req.session.messages ||= [{ role: "system", content: "You are a helpful assistant." }];
  req.session.messages.push({ role: "user", content: userText });

  try {
    const reply = await callAI(req.session.messages);
    req.session.messages.push({ role: "assistant", content: reply });
  } catch (e) {
    req.session.messages.push({ role: "assistant", content: `Error: ${e.message}` });
  }

  res.redirect("/chat");
});

async function callAI(messages) {
  const provider = (process.env.PROVIDER || "openai").toLowerCase();

  if (provider === "ollama") {
    const model = process.env.OLLAMA_MODEL || "llama3";
    const resp = await fetch("http://localhost:11434/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages })
    });

    if (!resp.ok) throw new Error(`Ollama: ${resp.status}`);
    const data = await resp.json();
    return data.message?.content || "(no response)";
  }

  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error("OPENAI_API_KEY is not set");
  const body = {
    model: "gpt-4o-mini",
    messages
  };

  const resp = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`
    },
    body: JSON.stringify(body)
  });

  if (!resp.ok) {
    const t = await resp.text();
    throw new Error(`OpenAI error ${resp.status}: ${t}`);
  }

  const data = await resp.json();
  return data.choices?.[0]?.message?.content || "(no response)";
}

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
