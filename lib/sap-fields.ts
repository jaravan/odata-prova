// The built-in mock rules: SAP's standard field names, as RAP and CDS APIs spell them
// (PurchaseOrder) and as classic Gateway services do, by their DDIC names (Ebeln), with
// numbers in SAP's standard ranges, and its standard values and codes (S/4HANA Best
// Practices). Same format as config.json's "mock" (see config.ts): any entry can be copied
// there and changed.
//
// They come last: config.json and what it extends win. A built-in rule that doesn't fit a
// property is skipped, and a running number is only for a number, or a text of at most 12
// (an ID, not a name: a Supplier of 100 is a company's name). A key named ID, Id, Number or
// Key is matched by its entity type's name: PurchaseOrder.ID by "PurchaseOrder" (see
// resolveMockRules in mock-rules.ts).

import type { MockWritten } from "./config.ts";

// The Incoterms most used, by their 2020 names
const INCOTERMS = {
  EXW: "Ex Works",
  FCA: "Free Carrier",
  CIF: "Cost, Insurance and Freight",
  DAP: "Delivered at Place",
  DDP: "Delivered Duty Paid",
};
// A sales document's processing and delivery status
const SD_STATUSES = {
  A: "Not yet processed",
  B: "Partially processed",
  C: "Completely processed",
};

// Any value config.json takes: "45########", "100..500", "EUR", 5, true, ["SA", "KR"]
const SAP_FIELDS: Record<string, MockWritten> = {
  // Purchase order and its items
  PurchaseOrder: "45########",
  PurchaseOrderId: "45########",
  Ebeln: "45########",
  PurchaseOrderItem: "####0",
  Ebelp: "####0",
  // Purchase requisition
  PurchaseRequisition: "001#######",
  PurchaseRequisitionId: "001#######",
  Banfn: "001#######",
  // Sales order and its items
  SalesOrder: "000#######",
  SalesOrderId: "000#######",
  Vbeln: "000#######",
  SalesOrderItem: "#####0",
  Posnr: "#####0",
  // Outbound delivery, billing document, material document
  OutboundDelivery: "008#######",
  DeliveryDocument: "008#######",
  BillingDocument: "009#######",
  MaterialDocument: "49########",
  Mblnr: "49########",
  // Business partners and materials, where they're IDs
  Supplier: "173#####",
  SupplierId: "173#####",
  Lifnr: "173#####",
  Customer: "171#####",
  CustomerId: "171#####",
  Kunnr: "171#####",
  Material: "TG##",
  MaterialId: "TG##",
  Matnr: "TG##",
  // Organisation, as Best Practices sets up sales and purchasing (plants and storage
  // locations follow the row's company code, see generate.ts)
  DistributionChannel: { "10": "Direct Sales" },
  Vtweg: { "10": "Direct Sales" },
  Division: { "00": "Cross-Division" },
  Spart: { "00": "Cross-Division" },
  PurchasingGroup: ["001", "002"],
  Ekgrp: ["001", "002"],
  // Logistics: document and product types, Incoterms, payment terms and the sales and
  // delivery statuses, with their texts. A sales order is OR in the APIs, TA in the DDIC.
  PurchaseOrderType: { NB: "Standard PO" },
  Bsart: { NB: "Standard PO" },
  SalesOrderType: { OR: "Standard Order" },
  SalesDocumentType: { OR: "Standard Order" },
  Auart: { TA: "Standard Order" },
  ProductType: {
    FERT: "Finished Product",
    HAWA: "Trading Goods",
    ROH: "Raw Material",
  },
  Mtart: {
    FERT: "Finished Product",
    HAWA: "Trading Goods",
    ROH: "Raw Material",
  },
  IncotermsClassification: INCOTERMS,
  Inco1: INCOTERMS,
  PaymentTerms: { "0001": "Pay immediately w/o deduction" },
  Zterm: { "0001": "Pay immediately w/o deduction" },
  OverallSDProcessStatus: SD_STATUSES,
  OverallDeliveryStatus: SD_STATUSES,
  DeliveryStatus: SD_STATUSES,
  Gbstk: SD_STATUSES,
  Lfstk: SD_STATUSES,
  // Finance: the leading ledger, and Best Practices' chart of accounts and controlling area
  Ledger: "0L",
  SourceLedger: "0L",
  Rldnr: "0L",
  ChartOfAccounts: "YCOA",
  Ktopl: "YCOA",
  ControllingArea: "A000",
  Kokrs: "A000",
};

export { SAP_FIELDS };
