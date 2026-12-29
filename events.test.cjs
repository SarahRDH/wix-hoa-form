const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function createHandler(initialData) {
    const data = structuredClone(initialData);
    const errors = [];
    const emails = [];
    const wixData = {
        query(collection) {
            let field;
            let value;
            return {
                eq(key, match) { field = key; value = match; return this; },
                descending() { return this; },
                limit() { return this; },
                async find() {
                    return { items: structuredClone((data[collection] || []).filter(item => item[field] === value)) };
                }
            };
        },
        async get(collection, id) {
            return structuredClone((data[collection] || []).find(item => item._id === id));
        },
        async update(collection, item) {
            const items = data[collection] || [];
            const index = items.findIndex(existing => existing._id === item._id);
            assert.notEqual(index, -1);
            items[index] = item;
            return item;
        },
        async insert(collection, item) {
            const inserted = { ...item, _id: 'inserted' };
            (data[collection] ||= []).push(inserted);
            return inserted;
        }
    };
    const logger = { log() {}, warn() {}, error(...args) { errors.push(args); } };
    const emailSource = fs.readFileSync(path.join(__dirname, 'recCenterEmail.jsw'), 'utf8')
        .replace(/^import .*;\s*$/gm, '')
        .replace('export async function emailRecCenterForm', 'async function emailRecCenterForm');
    const emailContext = {
        wixData,
        triggeredEmails: {
            async emailContact(emailId, contactId, options) {
                emails.push({ emailId, contactId, ...options });
            }
        },
        console: logger
    };
    vm.runInNewContext(`${emailSource}\nthis.emailRecCenterForm = emailRecCenterForm;`, emailContext);
    const source = fs.readFileSync(path.join(__dirname, 'events.js'), 'utf8')
        .replace(/^import .*;\s*$/gm, '')
        .replace('export async function wixStores_onOrderPaid', 'async function wixStores_onOrderPaid');
    const context = {
        wixData,
        emailRecCenterForm: emailContext.emailRecCenterForm,
        console: logger
    };
    vm.runInNewContext(`${source}\nthis.handler = wixStores_onOrderPaid;`, context);
    return { handler: context.handler, data, errors, emails };
}

function order(sku, total, id = 'order-1') {
    return {
        _id: id,
        currency: 'USD',
        totals: total === undefined ? {} : { total },
        lineItems: [{
            sku,
            customTextFields: [{ title: 'residentAddress', value: '123 Main St' }]
        }]
    };
}

test('appends resident dues and membership totals without affecting other purchases', async () => {
    const { handler, data } = createHandler({
        Import1: [{ _id: 'resident', full_address: '123 Main St', payment_notes: 'Previous payment' }]
    });
    await handler(order('hoa-dues-tier-one', 125));
    await handler(order('rec-center-resident', 75.5));
    await handler(order('key-fob', 20));
    assert.equal(data.Import1[0].payment_notes, 'Previous payment, USD 125, USD 75.5');
});

test('inserts a new non-resident and appends later membership payments to that record', async () => {
    const { handler, data } = createHandler({
        formSubsRecMember: [{ _id: 'form', form_property_address: '123 Main St' }]
    });
    await handler(order('rec-center-non-resident', 100));
    await handler(order('rec-center-non-resident', 0, 'order-2'));
    assert.equal(data.nonResidentsMainCollection.length, 1);
    assert.equal(data.nonResidentsMainCollection[0].payment_notes, 'USD 100, USD 0');
    assert.equal(data.nonResidentsMainCollection[0].rec_dues_paid, true);
});

test('updates an existing non-resident even when no form record is found', async () => {
    const { handler, data } = createHandler({
        nonResidentsMainCollection: [{ _id: 'non-resident', full_address: '123 Main St', payment_notes: 'USD 50' }]
    });
    await handler(order('rec-center-non-resident', 75));
    assert.equal(data.nonResidentsMainCollection[0].payment_notes, 'USD 50, USD 75');
});

test('preserves existing notes and reports missing payment totals', async () => {
    const { handler, data, errors } = createHandler({
        Import1: [{ _id: 'resident', full_address: '123 Main St', payment_notes: 'Existing note' }]
    });
    await handler(order('hoa-dues-tier-one', undefined));
    assert.equal(data.Import1[0].payment_notes, 'Existing note');
    assert.ok(errors.some(args => String(args[0]).includes('no valid total')));
    assert.equal(data.Import1[0].hoa_dues_paid, true);
});

test('updates the identified key-fob form with the total quantity across matching line items', async () => {
    const { handler, data, emails } = createHandler({
        formSubsRecNewKeyFob: [
            { _id: 'other', form_property_address: '123 Main St', form_key_fob_quantity: 9 },
            { _id: 'form', form_property_address: '123 Main St', form_key_fob_quantity: 1 }
        ]
    });
    const event = order('key-fob', 40);
    event.lineItems[0].quantity = 2;
    event.lineItems[0].customTextFields.push(
        { title: 'form_record_id', value: 'form' },
        { title: 'form_collection', value: 'formSubsRecNewKeyFob' }
    );
    event.lineItems.push(
        { physicalProperties: { sku: 'key-fob' }, quantity: 3 },
        { sku: 'unrelated', quantity: 10 }
    );
    await handler(event);
    assert.equal(data.formSubsRecNewKeyFob[1].form_key_fob_quantity, 5);
    assert.ok(data.formSubsRecNewKeyFob[1].payment_successful_date);
    assert.equal(data.formSubsRecNewKeyFob[0].form_key_fob_quantity, 9);
    assert.equal(emails.length, 1);
    assert.equal(emails[0].variables.keyFobQuantity, '5');
});

test('uses the key-fob address fallback rather than updating an unrelated form collection', async () => {
    const { handler, data, emails } = createHandler({
        formSubsRecNewKeyFob: [{ _id: 'fob', form_property_address: '123 Main St' }],
        formSubsRecMember: [{ _id: 'member', form_property_address: '123 Main St' }]
    });
    const event = order('key-fob', 20);
    event.lineItems[0].quantity = 2;
    event.lineItems[0].customTextFields.push(
        { title: 'form_record_id', value: 'member' },
        { title: 'form_collection', value: 'formSubsRecMember' }
    );
    await handler(event);
    assert.equal(data.formSubsRecNewKeyFob[0].form_key_fob_quantity, 2);
    assert.ok(data.formSubsRecNewKeyFob[0].payment_successful_date);
    assert.equal(data.formSubsRecMember[0].form_key_fob_quantity, undefined);
    assert.equal(emails[0].variables.keyFobQuantity, '2');
});

test('keeps key-fob and other form updates separate in a mixed order', async () => {
    const { handler, data } = createHandler({
        formSubsRecNewKeyFob: [{ _id: 'fob', form_property_address: '123 Main St' }],
        formSubsRecMember: [{ _id: 'member', form_property_address: '123 Main St' }]
    });
    const event = order('key-fob', 40);
    event.lineItems[0].quantity = 2;
    event.lineItems[0].customTextFields.push(
        { title: 'form_record_id', value: 'fob' },
        { title: 'form_collection', value: 'formSubsRecNewKeyFob' }
    );
    event.lineItems.push({ sku: 'rec-center-resident', quantity: 1 });
    await handler(event);
    assert.equal(data.formSubsRecNewKeyFob[0].form_key_fob_quantity, 2);
    assert.ok(data.formSubsRecNewKeyFob[0].payment_successful_date);
    assert.ok(data.formSubsRecMember[0].payment_successful_date);
});

test('reports invalid key-fob quantities without overwriting the existing quantity', async () => {
    const { handler, data, errors } = createHandler({
        formSubsRecNewKeyFob: [{ _id: 'fob', form_property_address: '123 Main St', form_key_fob_quantity: 7 }]
    });
    const event = order('key-fob', 20);
    event.lineItems[0].quantity = 2;
    event.lineItems.push({ sku: 'key-fob' });
    await handler(event);
    assert.equal(data.formSubsRecNewKeyFob[0].form_key_fob_quantity, 7);
    assert.ok(data.formSubsRecNewKeyFob[0].payment_successful_date);
    assert.ok(errors.some(args => String(args[0]).includes('invalid key-fob quantity')));
});

test('sends an empty key-fob quantity for a form without one', async () => {
    const { handler, emails } = createHandler({
        formSubsRecMember: [{ _id: 'member', form_property_address: '123 Main St' }]
    });
    await handler(order('rec-center-resident', 75));
    assert.equal(emails.length, 1);
    assert.equal(emails[0].variables.keyFobQuantity, '');
});
