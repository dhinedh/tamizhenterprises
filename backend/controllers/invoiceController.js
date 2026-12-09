const mongoose = require('mongoose');
const Invoice = require('../models/Invoice');
const Order = require('../models/Order');
const Store = require('../models/Store');
const Customer = require('../models/Customer');
const Stock = require('../models/Stock');
const StockLedger = require('../models/StockLedger');
const Product = require('../models/Product');
const User = require('../models/User');
const Salesman = require('../models/Salesman');
const { generateInvoicePDF } = require('../utils/pdfGenerator');

// @desc    Get all invoices
// @route   GET /api/invoices
const getInvoices = async (req, res) => {
  try {
    const { status, storeId, customerId, type, search, startDate, endDate } = req.query;
    const filter = {};

    if (status) filter.status = status;
    if (storeId) filter.storeId = storeId;
    if (customerId) filter.customerId = customerId;
    if (type === 'customer') {
      filter.customerId = { $ne: null };
    } else if (type === 'shop' || type === 'store') {
      filter.storeId = { $ne: null };
    }

    if (req.user && req.user.role === 'Store' && req.user.storeId) {
      filter.storeId = req.user.storeId;
    }
    if (req.user && req.user.role === 'Salesman' && req.user.salesmanId) {
      filter.salesmanId = req.user.salesmanId;
    }

    if (startDate || endDate) {
      filter.invoiceDate = {};
      if (startDate) filter.invoiceDate.$gte = new Date(startDate);
      if (endDate) filter.invoiceDate.$lte = new Date(endDate);
    }

    if (search) {
      filter.$or = [
        { invoiceNumber: { $regex: search, $options: 'i' } },
        { eWayBillNo: { $regex: search, $options: 'i' } }
      ];
    }

    const invoices = await Invoice.find(filter)
      .populate('storeId', 'name code phone city gstNumber')
      .populate('customerId', 'name phone address email gstNumber')
      .populate('orderId', 'orderNumber orderDate')
      .sort({ invoiceDate: -1 });

    res.json({ success: true, count: invoices.length, data: invoices });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Get single invoice
// @route   GET /api/invoices/:id
const getInvoiceById = async (req, res) => {
  try {
    const invoice = await Invoice.findById(req.params.id)
      .populate('storeId')
      .populate('customerId')
      .populate('orderId')
      .populate('salesmanId')
      .populate('items.productId');

    if (!invoice) {
      return res.status(404).json({ success: false, message: 'Invoice not found' });
    }

    res.json({ success: true, data: invoice });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Generate GST Invoice from Order
// @route   POST /api/invoices/generate-from-order/:orderId
const generateInvoiceFromOrder = async (req, res) => {
  try {
    const order = await Order.findById(req.params.orderId).populate('storeId');
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    if (order.invoiceId) {
      const existing = await Invoice.findById(order.invoiceId);
      if (existing) {
        return res.status(400).json({ success: false, message: 'Invoice already generated for this order', data: existing });
      }
    }

    const isCustomer = Boolean(order.customerId);
    const store = order.storeId;
    const count = await Invoice.countDocuments(
      isCustomer ? { customerId: { $ne: null } } : { storeId: { $ne: null }, customerId: null }
    );
    const invoiceNumber = String(count + 1).padStart(3, '0');

    let taxableSubtotal = 0;
    let totalDiscount = 0;
    let cgstTotal = 0;
    let sgstTotal = 0;
    let igstTotal = 0;
    let grandTotal = 0;

    const isInterstate = store && store.state && store.state.toLowerCase() !== 'tamil nadu';

    const invoiceItems = [];

    // Deduct stock, release reserved stock, and log to stock ledger
    for (const item of order.items) {
      const product = await Product.findById(item.productId);
      const totalQty = item.quantity + (item.freeQuantity || 0);

      const stock = await Stock.findOne({ productId: item.productId });
      if (!stock || stock.currentStock < item.quantity) {
        return res.status(400).json({
          success: false,
          message: `Insufficient physical stock for ${item.productName}. Current: ${stock ? stock.currentStock : 0}, Ordered: ${item.quantity}`
        });
      }

      // Deduct stock
      const balanceBefore = stock.currentStock;
      stock.currentStock -= item.quantity;
      if (order.status === 'Approved') {
        stock.reservedStock = Math.max(0, stock.reservedStock - totalQty);
      }
      stock.lastStockOutwardDate = new Date();
      await stock.save();

      // Log Stock Ledger
      await StockLedger.create({
        productId: item.productId,
        transactionType: 'OUTWARD_SALE',
        referenceType: 'Invoice',
        referenceId: invoiceNumber,
        quantity: -item.quantity,
        balanceBefore,
        balanceAfter: stock.currentStock,
        notes: `Sold via Invoice ${invoiceNumber} to ${store.name}`,
        performedBy: req.user ? req.user.name : 'Billing System'
      });

      const finalSellingPrice = Number(item.unitPrice);
      const mrp = Number(item.mrp || product?.mrp || finalSellingPrice || 0);
      const gstRate = item.gstRate !== undefined && item.gstRate !== null
        ? Number(item.gstRate)
        : (product?.gstRate !== undefined && product?.gstRate !== null ? Number(product.gstRate) : 0);

      const rateInclTax = finalSellingPrice;
      const rateExclTax = gstRate > 0 ? (finalSellingPrice / (1 + gstRate / 100)) : finalSellingPrice;

      const itemGross = item.quantity * finalSellingPrice;
      const discount = item.discountAmount || ((itemGross * (item.discountPercent || 0)) / 100);
      const itemTotal = Math.max(0, itemGross - discount);
      const taxable = gstRate > 0 ? (itemTotal / (1 + gstRate / 100)) : itemTotal;
      const taxAmount = itemTotal - taxable;

      let cgst = 0, sgst = 0, igst = 0;
      if (isInterstate) {
        igst = taxAmount;
        igstTotal += igst;
      } else {
        cgst = taxAmount / 2;
        sgst = taxAmount / 2;
        cgstTotal += cgst;
        sgstTotal += sgst;
      }

      taxableSubtotal += taxable;
      totalDiscount += discount;
      grandTotal += itemTotal;

      invoiceItems.push({
        productId: item.productId,
        name: item.productName,
        hsnCode: product ? product.hsnCode : '2106',
        quantity: item.quantity,
        freeQuantity: item.freeQuantity || 0,
        mrp,
        unitPrice: finalSellingPrice,
        rateInclTax,
        rateExclTax: Math.round(rateExclTax * 100) / 100,
        discountPercent: item.discountPercent || 0,
        discountAmount: Math.round(discount * 100) / 100,
        taxableValue: Math.round(taxable * 100) / 100,
        gstRate,
        cgstAmount: Math.round(cgst * 100) / 100,
        sgstAmount: Math.round(sgst * 100) / 100,
        igstAmount: Math.round(igst * 100) / 100,
        taxAmount: Math.round(taxAmount * 100) / 100,
        total: Math.round(itemTotal * 100) / 100
      });
    }

    const taxTotal = cgstTotal + sgstTotal + igstTotal;
    const dueDate = new Date();
    dueDate.setDate(dueDate.getDate() + (store.creditPeriodDays || 15));

    const invoice = await Invoice.create({
      invoiceNumber,
      orderId: order._id,
      storeId: store._id,
      salesmanId: order.salesmanId,
      invoiceDate: new Date(),
      dueDate,
      items: invoiceItems,
      taxableSubtotal,
      totalDiscount,
      cgstTotal,
      sgstTotal,
      igstTotal,
      taxTotal,
      grandTotal,
      paidAmount: 0,
      balanceAmount: grandTotal,
      status: 'Unpaid',
      saleType: order.paymentType === 'Cash' ? 'Cash' : 'Credit',
      eWayBillNo: grandTotal > 50000 ? `EWB-${Math.floor(100000000000 + Math.random() * 900000000000)}` : '',
      deliveryChallanNo: `DC-${invoiceNumber}`
    });

    // Update Order
    order.status = 'Processing';
    order.invoiceId = invoice._id;
    await order.save();

    // Update Store financial stats & outstanding
    store.outstandingBalance += grandTotal;
    store.totalOrdersCount = (store.totalOrdersCount || 0) + 1;
    store.totalOrderValue = (store.totalOrderValue || 0) + grandTotal;
    store.lastOrderDate = new Date();
    await store.save();

    res.status(201).json({ success: true, message: 'GST Invoice generated successfully', data: invoice });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Download / Stream PDF Invoice
// @route   GET /api/invoices/:id/pdf
const downloadInvoicePDF = async (req, res) => {
  try {
    const isObjectId = mongoose.Types.ObjectId.isValid(req.params.id);
    const invoice = await (isObjectId
      ? Invoice.findById(req.params.id)
      : Invoice.findOne({ invoiceNumber: req.params.id })
    ).populate('items.productId');

    if (!invoice) {
      return res.status(404).json({ success: false, message: 'Invoice not found' });
    }

    const scaleParam = req.query.scale || req.query.vScale;
    let vScale = 1.0;
    if (scaleParam) {
      const parsed = parseFloat(scaleParam);
      if (!isNaN(parsed) && parsed > 0) {
        vScale = parsed > 5 ? parsed / 100 : parsed;
      }
    }

    const storeId = invoice.storeId?._id || invoice.storeId;
    const customerId = invoice.customerId?._id || invoice.customerId;
    let store = storeId ? await Store.findById(storeId) : null;
    let customer = customerId ? await Customer.findById(customerId) : null;
    const party = store || customer || (typeof invoice.storeId === 'object' ? invoice.storeId : null) || (typeof invoice.customerId === 'object' ? invoice.customerId : null) || {};
    const owner = await User.findOne({ role: 'Owner' });

    await generateInvoicePDF(invoice, party, res, owner, vScale);
  } catch (error) {
    console.error('Invoice PDF generation error:', error);
    if (!res.headersSent) {
      res.status(500).json({ success: false, message: error.message });
    } else {
      res.end();
    }
  }
};

// @desc    Void an invoice
// @route   PUT /api/invoices/:id/void
const voidInvoice = async (req, res) => {
  try {
    const invoice = await Invoice.findById(req.params.id);
    if (!invoice) {
      return res.status(404).json({ success: false, message: 'Invoice not found' });
    }
    invoice.status = 'Cancelled';
    await invoice.save();
    res.json({ success: true, message: 'Invoice has been voided successfully', data: invoice });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Update invoice (bill no, date, customer/store, payment terms, status, items, totals)
// @route   PUT /api/invoices/:id
const updateInvoice = async (req, res) => {
  try {
    const invoice = await Invoice.findById(req.params.id);
    if (!invoice) {
      return res.status(404).json({ success: false, message: 'Invoice not found' });
    }

    const {
      invoiceNumber,
      invoiceDate,
      dueDate,
      status,
      saleType,
      taxMode,
      deliveryChallanNo,
      notes,
      items,
      customerId,
      storeId,
      paidAmount
    } = req.body;

    // If invoiceNumber changed, verify uniqueness within the same category (Shop vs Customer)
    if (invoiceNumber && invoiceNumber.trim().toUpperCase() !== invoice.invoiceNumber) {
      const isCust = Boolean(customerId !== undefined ? customerId : invoice.customerId);
      const query = isCust
        ? { customerId: { $ne: null }, invoiceNumber: invoiceNumber.trim().toUpperCase(), _id: { $ne: invoice._id } }
        : { storeId: { $ne: null }, customerId: null, invoiceNumber: invoiceNumber.trim().toUpperCase(), _id: { $ne: invoice._id } };

      const existing = await Invoice.findOne(query).populate('storeId customerId');
      if (existing) {
        const partyName = existing.storeId?.name || existing.customerId?.name || (isCust ? 'customers' : 'retail shops');
        return res.status(400).json({ 
          success: false, 
          message: `Warning: Invoice number "${invoiceNumber.trim().toUpperCase()}" already exists with that number! (Billed to: ${partyName}). Please enter a unique invoice number.` 
        });
      }
      invoice.invoiceNumber = invoiceNumber.trim().toUpperCase();
    }

    if (invoiceDate) invoice.invoiceDate = new Date(invoiceDate);
    if (dueDate) invoice.dueDate = new Date(dueDate);
    if (status) invoice.status = status;
    if (saleType) invoice.saleType = saleType;
    if (taxMode === 'exclusive' || taxMode === 'inclusive') invoice.taxMode = taxMode;
    if (deliveryChallanNo !== undefined) invoice.deliveryChallanNo = deliveryChallanNo;
    if (notes !== undefined) invoice.notes = notes;
    if (customerId !== undefined) invoice.customerId = customerId || null;
    if (storeId !== undefined) invoice.storeId = storeId || null;

    // If items are provided, recompute line items and financials
    if (Array.isArray(items) && items.length > 0) {
      const activeTaxMode = invoice.taxMode || 'inclusive';
      let taxableSubtotal = 0;
      let totalDiscount = 0;
      let cgstTotal = 0;
      let sgstTotal = 0;
      let taxTotal = 0;
      let grandTotal = 0;

      const updatedItems = items.map((item) => {
        const qty = Number(item.quantity) || 0;
        const enteredPrice = Number(item.unitPrice) || 0;
        const mrp = Number(item.mrp || item.productId?.mrp || enteredPrice || 0);
        const gst = Number(item.gstRate !== undefined && item.gstRate !== null ? item.gstRate : 0);
        const discPercent = Number(item.discountPercent) || 0;

        let rateInclTax, rateExclTax, taxable, tax, lineTotal, discAmt;
        if (activeTaxMode === 'exclusive') {
          rateExclTax = enteredPrice;
          rateInclTax = gst > 0 ? (rateExclTax * (1 + gst / 100)) : rateExclTax;
          const gross = qty * rateExclTax;
          discAmt = Number(item.discountAmount) || (gross * discPercent / 100);
          taxable = Math.max(0, gross - discAmt);
          tax = gst > 0 ? (taxable * (gst / 100)) : 0;
          lineTotal = taxable + tax;
        } else {
          rateInclTax = enteredPrice;
          rateExclTax = gst > 0 ? (enteredPrice / (1 + gst / 100)) : enteredPrice;
          const gross = qty * enteredPrice;
          discAmt = Number(item.discountAmount) || (gross * discPercent / 100);
          lineTotal = Math.max(0, gross - discAmt);
          taxable = gst > 0 ? (lineTotal / (1 + gst / 100)) : lineTotal;
          tax = lineTotal - taxable;
        }

        taxableSubtotal += taxable;
        totalDiscount += discAmt;
        cgstTotal += tax / 2;
        sgstTotal += tax / 2;
        taxTotal += tax;
        grandTotal += lineTotal;

        return {
          productId: item.productId?._id || item.productId,
          name: item.name,
          hsnCode: item.hsnCode || '3004',
          quantity: qty,
          freeQuantity: Number(item.freeQuantity) || 0,
          mrp,
          unitPrice: enteredPrice,
          rateInclTax: Math.round(rateInclTax * 100) / 100,
          rateExclTax: Math.round(rateExclTax * 100) / 100,
          discountPercent: discPercent,
          discountAmount: Math.round(discAmt * 100) / 100,
          taxableValue: Math.round(taxable * 100) / 100,
          gstRate: gst,
          cgstAmount: Math.round((tax / 2) * 100) / 100,
          sgstAmount: Math.round((tax / 2) * 100) / 100,
          igstAmount: 0,
          taxAmount: Math.round(tax * 100) / 100,
          total: Math.round(lineTotal * 100) / 100
        };
      });

      invoice.items = updatedItems;
      invoice.taxableSubtotal = Math.round(taxableSubtotal * 100) / 100;
      invoice.totalDiscount = Math.round(totalDiscount * 100) / 100;
      invoice.cgstTotal = Math.round(cgstTotal * 100) / 100;
      invoice.sgstTotal = Math.round(sgstTotal * 100) / 100;
      invoice.taxTotal = Math.round(taxTotal * 100) / 100;
      invoice.grandTotal = Math.round(grandTotal * 100) / 100;
      
      const paid = paidAmount !== undefined ? Number(paidAmount) : (invoice.paidAmount || 0);
      invoice.paidAmount = paid;
      invoice.balanceAmount = Math.max(0, invoice.grandTotal - paid);
      if (invoice.balanceAmount === 0 && invoice.grandTotal > 0) {
        invoice.status = 'Paid';
      }
    }

    await invoice.save();

    const populatedInvoice = await Invoice.findById(invoice._id)
      .populate('items.productId')
      .populate('storeId')
      .populate('customerId')
      .populate('salesmanId');

    res.json({
      success: true,
      message: 'Invoice updated successfully',
      data: populatedInvoice
    });
  } catch (error) {
    console.error('Update invoice error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Delete an invoice and restore stock
// @route   DELETE /api/invoices/:id
const deleteInvoice = async (req, res) => {
  try {
    const invoice = await Invoice.findById(req.params.id);
    if (!invoice) {
      return res.status(404).json({ success: false, message: 'Invoice not found' });
    }

    // 1. Restore stock for all items
    if (Array.isArray(invoice.items)) {
      for (const item of invoice.items) {
        if (item.productId) {
          const qtyToRestore = Number(item.quantity || 0) + Number(item.freeQuantity || 0);
          if (qtyToRestore > 0) {
            await Stock.findOneAndUpdate(
              { productId: item.productId },
              { $inc: { currentStock: qtyToRestore } }
            );
          }
        }
      }
    }

    // 2. Remove associated stock ledger entries
    await StockLedger.deleteMany({
      $or: [
        { referenceId: invoice.invoiceNumber },
        { billNumber: invoice.invoiceNumber }
      ]
    });

    // 3. Delete invoice document
    await Invoice.findByIdAndDelete(req.params.id);

    res.json({
      success: true,
      message: `Invoice #${invoice.invoiceNumber} deleted and stock restored successfully`
    });
  } catch (error) {
    console.error('Delete invoice error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

module.exports = {
  getInvoices,
  getInvoiceById,
  generateInvoiceFromOrder,
  downloadInvoicePDF,
  updateInvoice,
  voidInvoice,
  deleteInvoice
};
