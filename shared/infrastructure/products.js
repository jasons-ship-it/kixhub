/**********************************************************************
 * shared/infrastructure/products.js
 *
 * PURPOSE
 * -------
 * Load and cache authoritative product data from products.csv
 *********************************************************************/

const fs = require("fs");
const path = require("path");

const PRODUCTS_CSV_PATH = path.join(__dirname, "products.csv");

let productsCache = null;

function loadProducts() {
  if (!fs.existsSync(PRODUCTS_CSV_PATH)) {
    throw new Error(`[INFRA] products.csv not found at ${PRODUCTS_CSV_PATH}`);
  }

  const raw = fs.readFileSync(PRODUCTS_CSV_PATH, "utf8").trim();
  if (!raw) {
    throw new Error("[INFRA] products.csv is empty");
  }

  const lines = raw.split(/\r?\n/);
  const headers = lines.shift().split(",");

  const rows = lines.map(line => {
    const values = line.split(",");
    const row = {};
    headers.forEach((h, i) => {
      row[h.trim()] = values[i]?.trim() ?? "";
    });
    return row;
  });

  productsCache = rows;

  
}

function getProducts() {
  if (!productsCache) {
    throw new Error("[INFRA] Products not loaded");
  }
  return productsCache;
}

module.exports = {
  loadProducts,
  getProducts
};