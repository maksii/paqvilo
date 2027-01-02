// Dynamics 365 application messages (Sales, Marketing and Service stubs): Recalculate (goal rollups), SyncBulkOperation,
// SendBulkMail, ImmediateBook, CalculatePrice, ApplyRecordCreationAndUpdateRule and the sales conversions (WinQuote,
// ConvertQuoteToSalesOrder, ConvertSalesOrderToInvoice, GenerateQuoteFromOpportunity, CalculateActualValueOpportunity) and
// QualifyLead. Every operation is registered through
// registerAddon (dataverse-addon-common.mjs), so a trusted pack's dataverseMessages handler replaces it. Book,
// InstantiateTemplate and SendEmail are reused through api.registry. Guesses: the bulk-mail failure text, the
// SyncBulkOperation result and state mapping, the rollup column stem (goalattribute without "rollupfield"), and the answers
// for tables that are absent natively.
// ponytail: one GET page per query (the records default), QueryByAttribute is not modelled, no Exchange (EWS) attachments,
// a rollup query on a missing row does not restrict, and the time window is the goal's own dates (no entityfordateattribute join).
import { DataError } from './data-error.mjs';
import { argsOf, idOf, registerAddon, STAMPED_COLUMNS } from './dataverse-addon-common.mjs';
import { readMessageRecords, tablePrivilegeCheck } from './dataverse-message-context.mjs';
import { fromBulkDeleteJson, toFetchXml } from './dataverse-soap-query.mjs';
import { stampMs } from './runtime-clock.mjs';
import { parseXmlDocument } from './fetchxml-engine.mjs';
import { unsupportedTable } from './dataverse-operation-signatures.mjs';

// The tables CalculatePrice prices (Learn CalculatePriceRequest): the sales records and their product lines.
const PRICED_TABLES = new Set([
  'opportunity',
  'opportunityproduct',
  'quote',
  'quotedetail',
  'salesorder',
  'salesorderdetail',
  'invoice',
  'invoicedetail',
]);

const key = (value) => String(value ?? '').toLowerCase();
const sameId = (a, b) => key(a) === key(b);
const invalid = (message, innerCode = '0x80040203') => new DataError(message, 400, 'InvalidRequest', { innerCode });
const notFound = (logical, id) =>
  new DataError(`${logical} With Id = ${id} Does Not Exist`, 404, 'NotFound', { id, innerCode: '0x80040217' });
const iso = (at) => new Date(at).toISOString();
const RETAINED = /^retained$/i;
// goal amount columns by metric.amountdatatype: 0 money, 1 decimal, 2 integer.
const SUFFIX = ['money', 'decimal', 'integer'];
// AsyncOperation states for SyncBulkOperation: pause (Suspended, Pausing), resume (Ready) and cancel (Canceled).
const SYNC_ACTION = {
  0: { statecode: 1, statuscode: 21 },
  1: { statecode: 0, statuscode: 0 },
  2: { statecode: 3, statuscode: 32 },
};
const addAll = (into, from) => {
  for (const [name, value] of Object.entries(from)) into[name] = (into[name] ?? 0) + value;
  return into;
};
const logicalOf = (ref) =>
  String(ref?.['@odata.type'] ?? '')
    .split('.')
    .pop() || null;

// A reference argument (an entity object with @odata.type) as { logical, id }.
function refOf(args, name) {
  const ref = args[name];
  const logical = logicalOf(ref);
  if (!logical) throw invalid(`${name} must name its table in @odata.type.`);
  return { logical, id: idOf(ref) };
}

// Every goal the rollup writes must be writable by the caller. The check runs before the first write, so a refusal changes no goal.
function authorizeGoals(api, c, plan) {
  const mapping = api.store.resolveMapping('goal');
  for (const { node } of plan)
    api.principals.authorize({ user: c.user, entity: 'goal', operation: 'write', row: node, mapping });
}

function operations(api) {
  const { store } = api;
  // A sales message comes with the sales tables: without its table the organization does not have the message (recorded
  // 2026-12-23, two runs).
  const without = (table) => () => !store.state.mappings[table];
  const rowsOf = (logical) => store.state.tables[logical] ?? [];
  const mappingOf = (logical) => {
    try {
      return store.resolveMapping(logical);
    } catch {
      return null;
    }
  };
  const rowIn = (logical, id) => {
    const mapping = mappingOf(logical);
    if (!mapping || id == null) return null;
    return rowsOf(logical).find((row) => sameId(row[mapping.idColumn], id)) ?? null;
  };
  const write = (fn) => api.change(() => store.transact(fn, { isolated: true }));
  const need = tablePrivilegeCheck(api);
  // The handler another module registered (Book, InstantiateTemplate, SendEmail), called with a context of its own.
  const handlerOf = (name, binding = 'unbound', entity) => {
    const op = api.registry.find({ name, kind: 'action', binding, entity });
    if (!op) throw new Error(`${name} is not registered`);
    return op.handle;
  };

  // The rows of a FetchXML, through the records GET as the caller (one page, the GET default).
  async function rowsByXml(c, entity, xml) {
    const mapping = store.resolveMapping(entity);
    const path = `/api/data/${c.version}/${mapping.entitySet}`;
    const url = new URL(`${c.origin}${path}`);
    url.searchParams.set('fetchXml', xml);
    return (await readMessageRecords(api, c, url))?.value ?? [];
  }

  // The rows a QueryExpression JSON selects. DataSource "retained" selects none (the long-term store is not simulated).
  async function selectedRows(c, query) {
    const { DataSource, ...rest } = query ?? {};
    if (RETAINED.test(DataSource ?? '')) return { entity: rest.EntityName ?? null, rows: [] };
    const model = fromBulkDeleteJson(rest);
    const mapping = store.resolveMapping(model.entityName);
    const xml = toFetchXml(model, { primaryIdOf: () => mapping.idColumn });
    return { entity: model.entityName, rows: await rowsByXml(c, model.entityName, xml) };
  }

  // ---- Recalculate

  const parentOf = (goal) => (idOf(goal.parentgoalid) == null ? null : rowIn('goal', idOf(goal.parentgoalid)));
  const childrenOf = (goal) => rowsOf('goal').filter((row) => sameId(idOf(row.parentgoalid), goal.goalid));
  const rootOf = (goal) => {
    const seen = new Set([key(goal.goalid)]);
    let root = goal;
    for (let parent = parentOf(root); parent && !seen.has(key(parent.goalid)); parent = parentOf(root)) {
      seen.add(key(parent.goalid));
      root = parent;
    }
    return root;
  };

  // Rolled-up amounts of one goal's own metric, keyed by goal attribute (actual, inprogress, customrollupfield).
  async function ownValues(c, goal, suffix) {
    const totals = {};
    const metricId = idOf(goal.metricid);
    for (const rf of rowsOf('rollupfield').filter((row) => sameId(idOf(row.metricid), metricId))) {
      const mapping = store.resolveMapping(rf.sourceentity);
      const allowed = await allowedIds(c, goal, rf, suffix, mapping);
      const from = goal.goalstartdate ? Date.parse(goal.goalstartdate) : -Infinity;
      const to = goal.goalenddate ? Date.parse(goal.goalenddate) : Infinity;
      const matches = (row) =>
        (rf.sourcestate == null || row.statecode === rf.sourcestate) &&
        (rf.sourcestatus == null || row.statuscode === rf.sourcestatus) &&
        (!goal.consideronlygoalownersrecords || sameId(idOf(row.ownerid), idOf(goal.goalownerid))) &&
        (!rf.dateattribute || (Date.parse(row[rf.dateattribute]) >= from && Date.parse(row[rf.dateattribute]) <= to)) &&
        (allowed == null || allowed.has(key(row[mapping.idColumn])));
      const sum = rowsOf(rf.sourceentity)
        .filter(matches)
        .reduce((total, row) => total + (Number(row[rf.sourceattribute]) || 0), 0);
      addAll(totals, { [rf.goalattribute]: sum });
    }
    return totals;
  }

  // The ids a goal's rollup query selects for this column (rollupquery<stem><suffix>id), or null when no query is set.
  async function allowedIds(c, goal, rf, suffix, mapping) {
    const stem = String(rf.goalattribute).replace(/rollupfield$/, '');
    const query = rowIn('goalrollupquery', idOf(goal[`rollupquery${stem}${suffix}id`]));
    if (!query?.fetchxml) return null;
    const fetch = parseXmlDocument(query.fetchxml, { root: 'fetch' });
    const entity = fetch.children?.find((node) => node.name === 'entity')?.attrs?.name;
    if (!entity) throw invalid('Invalid FetchXML');
    const rows = await rowsByXml(c, entity, query.fetchxml);
    return new Set(rows.map((row) => key(row[mapping.idColumn])));
  }

  async function recalculate(c) {
    need(c, 'goal', 'Write');
    const goal = c.target.row;
    // A goal whose metric has no rollup field cannot roll up.
    if (!rowsOf('rollupfield').some((rf) => sameId(idOf(rf.metricid), idOf(goal.metricid)))) {
      throw new DataError(
        'For rollup to succeed atleast one rollup attribute needs to be associated with the goal metric',
        400,
        'InvalidRequest',
        { innerCode: '0x8004F681' },
      );
    }
    // Totals are computed (async) before the writes, which run in one synchronous store transaction.
    const plan = [];
    const compute = async (node, seen) => {
      const suffix = SUFFIX[rowIn('metric', idOf(node.metricid))?.amountdatatype ?? 1];
      const totals = node.rolluponlyfromchildgoals ? {} : await ownValues(c, node, suffix);
      for (const child of childrenOf(node)) {
        if (seen.has(key(child.goalid))) continue;
        seen.add(key(child.goalid));
        addAll(totals, await compute(child, seen));
      }
      plan.push({ node, totals, suffix });
      return totals;
    };
    const root = rootOf(goal);
    await compute(root, new Set([key(root.goalid)]));
    authorizeGoals(api, c, plan);
    await write(async () => {
      // All before the first write, whose steps would keep the message from starting again after a wait.
      await store.claimRows(plan.map(({ node }) => ['goal', node.goalid]));
      for (const { node, totals, suffix } of plan) {
        const target = Number(node[`target${suffix}`]) || 0;
        const actual = totals.actual ?? 0;
        const fields = {
          lastrolledupdate: iso(stampMs(api.store, api.clock)),
          percentage: target ? (actual / target) * 100 : 0,
        };
        for (const [attribute, value] of Object.entries(totals)) fields[`${attribute}${suffix}`] = value;
        await api.records.updateInternal(c, 'goal', node.goalid, fields, { authorized: true });
      }
    });
    return undefined;
  }

  // ---- SyncBulkOperation

  async function syncBulkOperation(c) {
    need(c, 'asyncoperation', 'Write');
    const args = argsOf(c);
    const change = SYNC_ACTION[Number(args.OperationType)];
    if (!change) throw invalid('OperationType must be 0 (pause), 1 (resume) or 2 (cancel).');
    const idColumn = store.resolveMapping('asyncoperation').idColumn;
    const ids = [];
    for (const query of Array.isArray(args.QuerySet) ? args.QuerySet : []) {
      const { entity, rows } = await selectedRows(c, query);
      // The rows are documented as bulk operation jobs; refusing a query on another table is a guess.
      if (entity !== 'asyncoperation') throw invalid('SyncBulkOperation selects asyncoperation rows only.');
      ids.push(...rows.map((row) => row[idColumn]));
    }
    await write(async () => {
      for (const id of ids) await store.updateRecordAsync('asyncoperation', id, change, c.identity);
    });
    return { Result: ids.length };
  }

  // ---- SendBulkMail

  async function sendBulkMail(c) {
    const args = argsOf(c);
    const template = rowIn('template', args.TemplateId);
    if (!template) throw notFound('template', args.TemplateId);
    const { rows: recipients } = await selectedRows(c, args.Query);
    const senderAddress = args.Sender?.internalemailaddress ?? args.Sender?.emailaddress1 ?? null;
    const instantiate = handlerOf('InstantiateTemplate');
    const send = handlerOf('SendEmail', 'entity', 'email');
    const emailIdColumn = store.resolveMapping('email').idColumn;
    await api.systemJob({ name: 'Bulk e-mail', operationtype: 2, callerId: c.user?.systemuserid }, async () => {
      let failed = 0;
      for (const recipient of recipients) {
        try {
          // One draft from the template for the regarding record, addressed to this recipient, then sent.
          const drafted = await instantiate({
            ...c,
            body: { TemplateId: args.TemplateId, ObjectType: args.RegardingType, ObjectId: args.RegardingId },
            params: {},
          });
          const emailId = drafted.body.value[0][emailIdColumn];
          const address = recipient.emailaddress1 ?? recipient.internalemailaddress ?? null;
          await write(() =>
            api.records.updateInternal(
              c,
              'email',
              emailId,
              { sender: senderAddress, torecipients: address },
              { authorized: true },
            ),
          );
          await send({
            ...c,
            target: { mapping: store.resolveMapping('email'), id: emailId, row: rowIn('email', emailId) },
            body: { IssueSend: true },
            params: {},
          });
        } catch {
          failed += 1;
        }
      }
      if (failed) {
        throw new DataError(
          `BulkMailOperationFailed: ${failed} of ${recipients.length} e-mails were not sent.`,
          500,
          'BulkMailOperationFailed',
          { innerCode: '0x8004502D' },
        );
      }
    });
    return undefined;
  }

  // ---- ImmediateBook, CalculatePrice, ApplyRecordCreationAndUpdateRule

  // The appointment is booked by the Book handler from the Target's own fields. The Exchange attachment parameters are ignored.
  async function immediateBook(c) {
    const booked = await handlerOf('Book')({ ...c, body: { ...argsOf(c).Target }, params: {} });
    const { TraceInfo, ...result } = booked.body.ValidationResult;
    return { ValidationResult: { ...result, TraceInfo: TraceInfo ?? { ErrorInfoList: [] } }, Notifications: [] };
  }

  // Only the priced tables have a CalculatePrice processor; any other table is the platform's unsupported-table answer.
  function calculatePrice(c) {
    const { logical, id } = refOf(argsOf(c), 'Target');
    if (!PRICED_TABLES.has(logical)) throw unsupportedTable('CalculatePrice', logical);
    if (!mappingOf(logical)) throw notFound(logical, id);
    return undefined;
  }

  // No rule can exist (convertrule is absent natively), so nothing is applied and the Target row is not read.
  function applyRecordCreation(c) {
    const { logical, id } = refOf(argsOf(c), 'Target');
    if (!mappingOf(logical)) throw notFound(logical, id);
    return undefined;
  }

  // ---- Sales conversions: WinQuote, ConvertQuoteToSalesOrder, ConvertSalesOrderToInvoice, GenerateQuoteFromOpportunity,
  // CalculateActualValueOpportunity (Learn Microsoft.Crm.Sdk.Messages and "Convert an opportunity to a quote, sales order,
  // or invoice": the records share their common data, and the products become the new record's line items).

  // A source row's columns that the target table also has, without its key, state, status or system stamps.
  const NOT_CARRIED = new Set([
    'statecode',
    'statuscode',
    'processid',
    'stageid',
    'traversedpath',
    'importsequencenumber',
  ]);
  const carriedColumns = (fromLogical, toLogical, row) => {
    const from = store.resolveMapping(fromLogical),
      to = store.resolveMapping(toLogical);
    const known = store.fieldDefinitions(toLogical);
    return Object.fromEntries(
      Object.entries(row).filter(
        ([name, value]) =>
          value != null &&
          Object.hasOwn(known, name) &&
          name !== from.idColumn &&
          name !== to.idColumn &&
          !STAMPED_COLUMNS.has(name) &&
          !NOT_CARRIED.has(name),
      ),
    );
  };
  const tableOrNotFound = (logical, id) => {
    if (!mappingOf(logical)) throw notFound(logical, id);
    return store.resolveMapping(logical);
  };
  const recordOrNotFound = (logical, id) => {
    tableOrNotFound(logical, id);
    const row = rowIn(logical, id);
    if (!row) throw notFound(logical, id);
    return row;
  };
  const stateOf = (row) => Number(row?.statecode?.value ?? row?.statecode ?? 0);
  // The default status of a state (SetState Status -1) from the table's state metadata.
  const defaultStatus = (logical, state, fallback) => {
    const definition = store.fieldDefinitions(logical).statecode;
    const option = (definition?.states ?? definition?.options ?? []).find((item) => Number(item.value) === state);
    return option?.defaultStatus == null ? fallback : Number(option.defaultStatus);
  };
  const lookupTo = (logical, id) => ({ id: key(id), logical_name: logical });
  // The record a function answers with: the new row, restricted to a ColumnSet's columns when it names some.
  const answerRow = (row, columnSet, idColumn) => {
    const columns = Array.isArray(columnSet?.Columns) ? columnSet.Columns : null;
    if (!columns || columnSet?.AllColumns === true) return row;
    return Object.fromEntries(Object.entries(row).filter(([name]) => name === idColumn || columns.includes(name)));
  };

  // The new record and its line items, copied from `source` and its `lines`, in one write.
  async function convertRecord(c, { from, to, sourceId, lineFrom, lineTo, sourceLookup, lineLookup, lineParent }) {
    const source = recordOrNotFound(from, sourceId);
    const target = tableOrNotFound(to, null);
    need(c, from, 'read');
    need(c, to, 'create');
    const lines = mappingOf(lineFrom) ? rowsOf(lineFrom).filter((row) => sameId(idOf(row[lineParent]), sourceId)) : [];
    if (lines.length) need(c, lineTo, 'create');
    return write(async () => {
      const created = await api.records.createInternal(
        c,
        to,
        { ...carriedColumns(from, to, source), [sourceLookup]: lookupTo(from, sourceId) },
        { authorized: true },
      );
      const createdId = created[target.idColumn];
      for (const line of lines)
        await api.records.createInternal(
          c,
          lineTo,
          { ...carriedColumns(lineFrom, lineTo, line), [lineLookup]: lookupTo(to, createdId) },
          { authorized: true },
        );
      return rowIn(to, createdId) ?? created;
    });
  }

  async function winQuote(c) {
    const args = argsOf(c);
    const close = args.QuoteClose ?? {};
    const quoteId = idOf(close['quoteid@odata.bind'] ?? close.quoteid);
    if (!quoteId) throw invalid('QuoteClose must name its quote (quoteid).');
    const quote = recordOrNotFound('quote', quoteId);
    tableOrNotFound('quoteclose', null);
    need(c, 'quote', 'write');
    // Only an active quote can be won (QuoteState Active 1); Won is 2.
    if (stateOf(quote) !== 1) throw invalid('The quote must be active to be won.');
    const status = Number(args.Status ?? -1);
    const statuscode = status === -1 ? defaultStatus('quote', 2, 4) : status;
    const values = Object.fromEntries(
      Object.entries(close).filter(([name]) => !name.includes('@') && name !== 'quoteid' && name !== 'activityid'),
    );
    await write(async () => {
      await store.claimRows([['quote', quoteId]]);
      await api.records.createInternal(
        c,
        'quoteclose',
        { ...values, quoteid: lookupTo('quote', quoteId) },
        { authorized: true },
      );
      await api.records.updateInternal(c, 'quote', quoteId, { statecode: 2, statuscode }, { authorized: true });
    });
    return undefined;
  }

  async function convertQuoteToSalesOrder(c) {
    const args = argsOf(c);
    const quote = recordOrNotFound('quote', args.QuoteId);
    // An active or won quote converts (QuoteState Active 1, Won 2); a draft or closed one does not.
    if (![1, 2].includes(stateOf(quote))) throw invalid('Only an active or won quote can be converted to an order.');
    const order = await convertRecord(c, {
      from: 'quote',
      to: 'salesorder',
      sourceId: args.QuoteId,
      lineFrom: 'quotedetail',
      lineTo: 'salesorderdetail',
      sourceLookup: 'quoteid',
      lineLookup: 'salesorderid',
      lineParent: 'quoteid',
    });
    return answerRow(order, args.ColumnSet, store.resolveMapping('salesorder').idColumn);
  }

  async function convertSalesOrderToInvoice(c) {
    const args = argsOf(c);
    recordOrNotFound('salesorder', args.SalesOrderId);
    const invoice = await convertRecord(c, {
      from: 'salesorder',
      to: 'invoice',
      sourceId: args.SalesOrderId,
      lineFrom: 'salesorderdetail',
      lineTo: 'invoicedetail',
      sourceLookup: 'salesorderid',
      lineLookup: 'invoiceid',
      lineParent: 'salesorderid',
    });
    return answerRow(invoice, args.ColumnSet, store.resolveMapping('invoice').idColumn);
  }

  async function generateQuoteFromOpportunity(c) {
    const args = argsOf(c);
    const opportunity = recordOrNotFound('opportunity', args.OpportunityId);
    // An open opportunity generates quotes (OpportunityState Open 0).
    if (stateOf(opportunity) !== 0) throw invalid('Only an open opportunity can generate a quote.');
    const quote = await convertRecord(c, {
      from: 'opportunity',
      to: 'quote',
      sourceId: args.OpportunityId,
      lineFrom: 'opportunityproduct',
      lineTo: 'quotedetail',
      sourceLookup: 'opportunityid',
      lineLookup: 'quoteid',
      lineParent: 'opportunityid',
    });
    return answerRow(quote, args.ColumnSet, store.resolveMapping('quote').idColumn);
  }

  // The actual value of a won opportunity: the sum of its products' extended amounts, else its estimated value (Learn:
  // Actual Revenue "defaults to the Est. Revenue value when an opportunity is won"). The value is written to actualvalue.
  async function calculateActualValueOpportunity(c) {
    const args = argsOf(c);
    const opportunity = recordOrNotFound('opportunity', args.OpportunityId);
    need(c, 'opportunity', 'write');
    if (stateOf(opportunity) !== 1) throw invalid('The opportunity must be won to calculate its actual value.');
    const amount = (value) => Number(value?.value ?? value ?? 0) || 0;
    const products = mappingOf('opportunityproduct')
      ? rowsOf('opportunityproduct').filter((row) => sameId(idOf(row.opportunityid), args.OpportunityId))
      : [];
    const value = products.length
      ? products.reduce((sum, row) => sum + amount(row.extendedamount), 0)
      : amount(opportunity.estimatedvalue);
    await write(() =>
      api.records.updateInternal(c, 'opportunity', args.OpportunityId, { actualvalue: value }, { authorized: true }),
    );
    return { Value: value };
  }

  // ---- QualifyLead (Learn QualifyLeadRequest, https://learn.microsoft.com/dotnet/api/microsoft.crm.sdk.messages.qualifyleadrequest,
  // and the Web API QualifyLead action bound to lead): an open lead becomes Qualified (LeadState 1) with the given status
  // and, as asked, an account, a contact and an opportunity that name it (originatingleadid). With both an account and a
  // contact, the account is the contact's parent customer and the contact the account's primary contact (Learn, "Notes for
  // Callers"). The response is the created records' references (QualifyLeadResponse.CreatedEntities). Guesses: the copied
  // columns (every column the new table also has; the account name from companyname and the opportunity name from subject,
  // as the default lead mappings), no account for a lead without a company name, the opportunity customer
  // (OpportunityCustomerId, else the new account, else the new contact), the refusal texts and no duplicate detection.
  const QUALIFIED = 1;
  const reference = (logical, id) => ({
    '@odata.type': `#Microsoft.Dynamics.CRM.${logical}`,
    [store.resolveMapping(logical).idColumn]: key(id),
  });
  // The values of a new or updated row that its table defines.
  const known = (logical, values) => {
    const fields = store.fieldDefinitions(logical);
    return Object.fromEntries(
      Object.entries(values).filter(([name, value]) => value != null && Object.hasOwn(fields, name)),
    );
  };
  const optionalRef = (args, name) => (args[name] == null ? null : refOf(args, name));
  const qualifiedStatus = (status) => {
    // Status is an Edm.Int32: a missing one is -1 (the state's default status); anything but an integer is refused.
    if (typeof status !== 'number' || !Number.isSafeInteger(status))
      throw invalid('Status must be an integer status code.');
    const statuscode = status === -1 ? defaultStatus('lead', QUALIFIED, 3) : status;
    const statuses = store.fieldDefinitions('lead').statuscode?.statuses;
    if (
      Array.isArray(statuses) &&
      !statuses.some((item) => Number(item.value) === statuscode && Number(item.state) === QUALIFIED)
    )
      throw invalid(`${statuscode} is not a valid status code for the Qualified state of lead.`);
    return statuscode;
  };
  const createRow = async (c, logical, values) => {
    const row = await api.records.createInternal(c, logical, values, { authorized: true });
    return row[store.resolveMapping(logical).idColumn];
  };
  async function qualifiedOpportunity(c, lead, origin, { account, contact, customer, currency, campaign }) {
    let buyer = null;
    if (customer) buyer = lookupTo(customer.logical, customer.id);
    else if (account) buyer = lookupTo('account', account);
    else if (contact) buyer = lookupTo('contact', contact);
    return createRow(
      c,
      'opportunity',
      known('opportunity', {
        ...carriedColumns('lead', 'opportunity', lead),
        name: lead.subject,
        originatingleadid: origin,
        customerid: buyer,
        parentaccountid: account ? lookupTo('account', account) : null,
        parentcontactid: contact ? lookupTo('contact', contact) : null,
        transactioncurrencyid: currency ? lookupTo('transactioncurrency', currency.id) : null,
        campaignid: campaign ? lookupTo(campaign.logical, campaign.id) : null,
      }),
    );
  }
  async function qualifyLead(c) {
    const args = argsOf(c);
    const lead = c.target?.row;
    const leadId = c.target?.id;
    if (!lead) throw notFound('lead', leadId);
    need(c, 'lead', 'write');
    if (stateOf(lead) !== 0) throw invalid('The lead is already closed: only an open lead can be qualified.');
    const statuscode = qualifiedStatus(args.Status ?? -1);
    const wanted = {
      account: args.CreateAccount === true && Boolean(String(lead.companyname ?? '').trim()),
      contact: args.CreateContact === true,
      opportunity: args.CreateOpportunity === true,
    };
    for (const [logical, create] of Object.entries(wanted))
      if (create) {
        tableOrNotFound(logical, null);
        need(c, logical, 'create');
      }
    const refs = {
      currency: optionalRef(args, 'OpportunityCurrencyId'),
      customer: optionalRef(args, 'OpportunityCustomerId'),
      campaign: optionalRef(args, 'SourceCampaignId'),
    };
    for (const ref of Object.values(refs)) if (ref) recordOrNotFound(ref.logical, ref.id);
    const origin = lookupTo('lead', leadId);
    return write(async () => {
      await store.claimRows([['lead', leadId]]);
      const created = [];
      const account = wanted.account
        ? await createRow(
            c,
            'account',
            known('account', {
              ...carriedColumns('lead', 'account', lead),
              name: lead.companyname,
              originatingleadid: origin,
            }),
          )
        : null;
      if (account) created.push(reference('account', account));
      const contact = wanted.contact
        ? await createRow(
            c,
            'contact',
            known('contact', {
              ...carriedColumns('lead', 'contact', lead),
              originatingleadid: origin,
              parentcustomerid: account ? lookupTo('account', account) : null,
            }),
          )
        : null;
      if (contact) created.push(reference('contact', contact));
      if (account && contact)
        await api.records.updateInternal(
          c,
          'account',
          account,
          known('account', { primarycontactid: lookupTo('contact', contact) }),
          { authorized: true },
        );
      const opportunity = wanted.opportunity
        ? await qualifiedOpportunity(c, lead, origin, { account, contact, ...refs })
        : null;
      if (opportunity) created.push(reference('opportunity', opportunity));
      await api.records.updateInternal(
        c,
        'lead',
        leadId,
        {
          ...known('lead', { qualifyingopportunityid: opportunity ? lookupTo('opportunity', opportunity) : null }),
          statecode: QUALIFIED,
          statuscode,
        },
        { authorized: true },
      );
      return created;
    });
  }

  return [
    // Guesses: the percentage is 0 when the target is unset; rollup attribute names are read from goalattribute.
    {
      name: 'Recalculate',
      kind: 'action',
      binding: 'entity',
      entity: 'goal',
      signature: { params: [] },
      handle: recalculate,
    },
    {
      name: 'SyncBulkOperation',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['QuerySet', 'Collection(Edm.Untyped)'],
          ['OperationType', 'Edm.Int32'],
        ],
        response: [['Result', 'Edm.Int32']],
      },
      handle: syncBulkOperation,
    },
    {
      // Query is mscrm.QueryBase natively (QueryExpression JSON here, the type is not declared); Sender is a crmbaseentity.
      name: 'SendBulkMail',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['Sender', 'mscrm.crmbaseentity'],
          ['TemplateId', 'Edm.Guid'],
          ['RegardingType', 'Edm.String'],
          ['RegardingId', 'Edm.Guid'],
          ['Query', 'Edm.Untyped'],
        ],
      },
      handle: sendBulkMail,
    },
    {
      // ValidationResult and BusinessNotification are not declared here, so Edm.Untyped stands in (as the Book CSDL does).
      name: 'ImmediateBook',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['Target', 'mscrm.crmbaseentity'],
          ['AttachmentIds', 'Collection(Edm.String)'],
          ['EWSUrl', 'Edm.String'],
          ['AttachmentToken', 'Edm.String'],
        ],
        response: [
          ['ValidationResult', 'Edm.Untyped'],
          ['Notifications', 'Collection(Edm.Untyped)'],
        ],
      },
      handle: immediateBook,
    },
    // Internal-only (custom pricing): the pack hook dataverseMessages.CalculatePrice replaces this default.
    // The 404 for an absent table and the 204 otherwise are guesses.
    {
      name: 'CalculatePrice',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['Target', 'mscrm.crmbaseentity'],
          ['ParentId', 'Edm.Guid'],
        ],
      },
      handle: calculatePrice,
    },
    {
      name: 'ApplyRecordCreationAndUpdateRule',
      kind: 'action',
      binding: 'unbound',
      signature: { params: [['Target', 'mscrm.crmbaseentity']] },
      handle: applyRecordCreation,
    },
    // Sales conversions. Guesses: the state checks' error texts, the copied columns (every column both tables have) and
    // the written actualvalue.
    {
      name: 'WinQuote',
      absent: without('quote'),
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['QuoteClose', 'mscrm.crmbaseentity'],
          ['Status', 'Edm.Int32'],
        ],
      },
      handle: winQuote,
    },
    {
      name: 'ConvertQuoteToSalesOrder',
      absent: without('quote'),
      kind: 'function',
      binding: 'unbound',
      signature: {
        params: [
          ['QuoteId', 'Edm.Guid'],
          ['ColumnSet', 'mscrm.ColumnSet'],
        ],
        returns: 'mscrm.crmbaseentity',
      },
      handle: convertQuoteToSalesOrder,
    },
    {
      name: 'ConvertSalesOrderToInvoice',
      absent: without('salesorder'),
      kind: 'function',
      binding: 'unbound',
      signature: {
        params: [
          ['SalesOrderId', 'Edm.Guid'],
          ['ColumnSet', 'mscrm.ColumnSet'],
        ],
        returns: 'mscrm.crmbaseentity',
      },
      handle: convertSalesOrderToInvoice,
    },
    {
      name: 'GenerateQuoteFromOpportunity',
      absent: without('opportunity'),
      kind: 'function',
      binding: 'unbound',
      signature: {
        params: [
          ['OpportunityId', 'Edm.Guid'],
          ['ColumnSet', 'mscrm.ColumnSet'],
        ],
        returns: 'mscrm.crmbaseentity',
      },
      handle: generateQuoteFromOpportunity,
    },
    {
      name: 'QualifyLead',
      absent: () => store.state.mappings.lead?.standIn === true && !store.state.tables.lead?.length,
      kind: 'action',
      binding: 'entity',
      entity: 'lead',
      signature: {
        params: [
          ['CreateAccount', 'Edm.Boolean'],
          ['CreateContact', 'Edm.Boolean'],
          ['CreateOpportunity', 'Edm.Boolean'],
          ['OpportunityCurrencyId', 'mscrm.transactioncurrency'],
          ['OpportunityCustomerId', 'mscrm.crmbaseentity'],
          ['SourceCampaignId', 'mscrm.crmbaseentity'],
          ['Status', 'Edm.Int32'],
          ['SuppressDuplicateDetection', 'Edm.Boolean'],
          ['ProcessInstanceId', 'mscrm.crmbaseentity'],
        ],
        returns: 'Collection(mscrm.crmbaseentity)',
      },
      handle: qualifyLead,
    },
    {
      name: 'CalculateActualValueOpportunity',
      absent: without('opportunity'),
      kind: 'function',
      binding: 'unbound',
      signature: { params: [['OpportunityId', 'Edm.Guid']], response: [['Value', 'Edm.Decimal']] },
      handle: calculateActualValueOpportunity,
    },
  ];
}

// QualifyLead binds to mscrm.lead, a Dynamics 365 Sales table that the standard table reference (dataverse-standard)
// does not hold. Without a lead table the bound action would name an undeclared EntityType in $metadata, so the module
// seeds an insert-only stand-in, as dataverse-standard seeds the standard tables: the Learn lead table's names (entity set
// leads, key leadid, primary name fullname) and the columns QualifyLead reads and writes, with the documented lead
// states (Open 0, Qualified 1, Disqualified 2) and status reasons. A project's own lead table is never changed.
const LEAD_STATUS = [
  [1, 0, 'New'],
  [2, 0, 'Contacted'],
  [3, 1, 'Qualified'],
  [4, 2, 'Lost'],
  [5, 2, 'Cannot Contact'],
  [6, 2, 'No Longer Interested'],
  [7, 2, 'Canceled'],
];
const leadStandIn = () => ({
  logicalName: 'lead',
  entitySet: 'leads',
  idColumn: 'leadid',
  nameColumn: 'fullname',
  userConfigured: true,
  dataverseOnly: true,
  standIn: true,
  tableType: 'Standard',
  fields: {
    leadid: { dataverseType: 'uniqueidentifier' },
    fullname: { dataverseType: 'nvarchar' },
    firstname: { dataverseType: 'nvarchar' },
    lastname: { dataverseType: 'nvarchar' },
    subject: { dataverseType: 'nvarchar' },
    companyname: { dataverseType: 'nvarchar' },
    emailaddress1: { dataverseType: 'nvarchar' },
    statecode: {
      dataverseType: 'state',
      states: [
        { value: 0, defaultStatus: 1, label: 'Open' },
        { value: 1, defaultStatus: 3, label: 'Qualified' },
        { value: 2, defaultStatus: 4, label: 'Disqualified' },
      ],
    },
    statuscode: {
      dataverseType: 'status',
      statuses: LEAD_STATUS.map(([value, state, label]) => ({ value, state, label })),
    },
  },
  relationships: {},
});
function seedLead(store) {
  const { state } = store;
  state.mappings ??= {};
  state.tables ??= {};
  if (state.mappings.lead) return;
  state.mappings.lead = leadStandIn();
  state.tables.lead ??= [];
}

function install(api) {
  api.store.transact(() => seedLead(api.store), { cloneResult: !api.store.isInitializing?.() });
  for (const op of operations(api)) registerAddon(api, op);
}

function reset(api) {
  return api.store.transact(() => seedLead(api.store));
}

/** Capability record for the capability registry; dataverse-extensions.mjs adds the operations install registered. */
function describe() {
  return {
    name: 'dataverse-addon-d365',
    version: 1,
    kind: 'dataverse-extension',
    level: 'contract',
    reason:
      'Store-backed stand-ins for Sales, Marketing and Service messages whose results, state mapping and absent-table answers are guesses (module header).',
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}

export const EXTENSION = {
  name: 'dataverse-addon-d365',
  install,
  reset,
  seedMappings: (api) => seedLead(api.store),
  describe,
};
