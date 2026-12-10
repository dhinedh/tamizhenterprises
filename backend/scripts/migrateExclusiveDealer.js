const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const dns = require('dns');
try { dns.setServers(['8.8.8.8', '1.1.1.1']); } catch (e) {}
const mongoose = require('mongoose');

async function run() {
  await mongoose.connect(process.env.MONGODB_URI);
  const Invoice = require('../models/Invoice');
  const invoices = await Invoice.find({ storeId: { $ne: null } });
  console.log('Found dealer/store invoices:', invoices.length);

  for (const inv of invoices) {
    const oldTotal = inv.grandTotal;
    inv.taxMode = 'exclusive';
    let taxableSubtotal = 0;
    let cgstTotal = 0;
    let sgstTotal = 0;
    let taxTotal = 0;
    let grandTotal = 0;

    for (const it of inv.items) {
      const qty = Number(it.quantity || 0);
      const baseRate = Number(it.unitPrice || it.rateExclTax || it.rateInclTax || 0);
      const gstRate = Number(it.gstRate || 0);
      const disc = Number(it.discountAmount || 0);

      const rateExclTax = baseRate;
      const rateInclTax = gstRate > 0 ? (baseRate * (1 + gstRate / 100)) : baseRate;
      const taxable = Math.max(0, qty * baseRate - disc);
      const tax = gstRate > 0 ? (taxable * (gstRate / 100)) : 0;
      const lineTotal = taxable + tax;

      it.unitPrice = baseRate;
      it.rateExclTax = Math.round(rateExclTax * 100) / 100;
      it.rateInclTax = Math.round(rateInclTax * 100) / 100;
      it.taxableValue = Math.round(taxable * 100) / 100;
      it.cgstAmount = Math.round((tax / 2) * 100) / 100;
      it.sgstAmount = Math.round((tax / 2) * 100) / 100;
      it.igstAmount = 0;
      it.taxAmount = Math.round(tax * 100) / 100;
      it.total = Math.round(lineTotal * 100) / 100;

      taxableSubtotal += taxable;
      cgstTotal += tax / 2;
      sgstTotal += tax / 2;
      taxTotal += tax;
      grandTotal += lineTotal;
    }

    inv.taxableSubtotal = Math.round(taxableSubtotal * 100) / 100;
    inv.cgstTotal = Math.round(cgstTotal * 100) / 100;
    inv.sgstTotal = Math.round(sgstTotal * 100) / 100;
    inv.igstTotal = 0;
    inv.taxTotal = Math.round(taxTotal * 100) / 100;
    inv.grandTotal = Math.round(grandTotal * 100) / 100;
    inv.balanceAmount = Math.max(0, inv.grandTotal - Number(inv.paidAmount || 0));

    await inv.save();
    console.log(`Updated Invoice #${inv.invoiceNumber}: ${oldTotal} -> ${inv.grandTotal} (taxMode=exclusive)`);
  }
  await mongoose.disconnect();
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
