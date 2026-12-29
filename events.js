import wixData from 'wix-data';
import { emailRecCenterForm } from 'backend/recCenterEmail.jsw';

const RESIDENTS_COLLECTION = "Import1"; 
const NON_RESIDENTS_COLLECTION = "nonResidentsMainCollection";

function appendPaymentAmount(item, paymentAmount) {
    if (paymentAmount === null) return;
    item.payment_notes = item.payment_notes
        ? `${item.payment_notes}, ${paymentAmount}`
        : paymentAmount;
}

// Helper: update payment_successful_date on the NEWEST matching form submission
async function updateCollectionPaymentDate(collectionId, residentAddress, paymentDate, formPayload = null, additionalFields = {}) {
    try {
        console.log(`Updating payment_successful_date in ${collectionId} for address:`, residentAddress);

        // If the order included a sanitized form payload with the inserted record id, prefer updating by id
        if (formPayload && formPayload.form_record_id &&
            (!formPayload.form_collection || formPayload.form_collection === collectionId)) {
            const targetCollection = collectionId;
            const formId = formPayload.form_record_id;
            try {
                console.log(`Attempting to update by id ${formId} in collection ${targetCollection}`);
                const existing = await wixData.get(targetCollection, formId);
                if (existing) {
                    existing.payment_successful_date = paymentDate;
                    Object.assign(existing, additionalFields);
                    const updated = await wixData.update(targetCollection, existing);
                    console.log(`Updated record by id in ${targetCollection}:`, JSON.stringify(updated, null, 2));
                    return;
                }
            } catch (errById) {
                console.warn(`Could not update by id ${formId} in ${targetCollection}, falling back to address query:`, errById);
                // fall through to address-based update
            }
        }

        // Fallback: Find newest record for this address (by _createdDate)
        const result = await wixData.query(collectionId)
            .eq("form_property_address", residentAddress)
            .descending("_createdDate")
            .limit(1)
            .find();

        if (!result.items.length) {
            console.log(`No records found in ${collectionId} for address:`, residentAddress);
            return;
        }

        const item = result.items[0];
        console.log(`Newest record in ${collectionId} for address ${residentAddress}:`, JSON.stringify(item, null, 2));

        item.payment_successful_date = paymentDate;
        Object.assign(item, additionalFields);

        const updated = await wixData.update(collectionId, item);
        console.log(`Updated newest record in ${collectionId} for address ${residentAddress}:`, JSON.stringify(updated, null, 2));

    } catch (err) {
        console.error(`Error updating newest record in ${collectionId} for address ${residentAddress}:`, err);
    }
}


/**
 * Runs when a Wix Stores order is marked as PAID.
 */
export async function wixStores_onOrderPaid(event) {
    console.log("=== wixStores_onOrderPaid FIRED ===");
    console.log("Event object (trimmed):", JSON.stringify({
        _id: event._id,
        status: event.status,
        lineItemsCount: event.lineItems && event.lineItems.length
    }, null, 2));

    try {
        console.log("Order ID:", event._id);
        console.log("Order status:", event.status);

        const lineItems = event.lineItems || [];
        console.log("Line items count:", lineItems.length);

        // 🔹 SKUs that represent HOA dues payments (for Residents.hoa_dues_paid)
        const HOA_DUES_SKUS = [
            "hoa-dues-tier-one",
            "hoa-and-rec-dues-bundle",
            "hoa-dues-tier-two",
            "hoa-dues-tier-three"
        ];

        // 🔹 SKUs that represent Rec dues payments (for Residents.rec_dues_paid)
        const REC_DUES_SKUS = [
            "rec-center-non-resident",
            "rec-center-resident",
            "hoa-dues-tier-three",
            "hoa-and-rec-dues-bundle", // bundle covers Rec dues too
        ];

        // 🔹 SKUs that trigger payment_successful_date updates in each form collection
        const HOA_T1_T2_FORM_SKUS = [
            "hoa-dues-tier-one",
            "hoa-dues-tier-two"
        ];

        const HOA_T3_FORM_SKUS = [
            "hoa-dues-tier-three",
            "hoa-and-rec-dues-bundle"
        ];

        const REC_MEMBER_FORM_SKUS = [
            "rec-center-non-resident",
            "rec-center-resident"
        ];

        const REC_KEY_FOB_FORM_SKUS = [
            "key-fob"
        ];

        const PAVILION_FORM_SKUS = [
            "pavilion-2-hrs",
            "pavilion-4-hours",
            "pavilion-jumbo",
            "pavilion-jumbo-4-hours"
        ];

        let hoaDuesPurchased = false;
        let recDuesPurchased = false;

        let updateTier1and2Forms = false;
        let updateTier3Forms = false;
        let updateRecMemberForms = false;
        let updateKeyFobForms = false;
        let updatePavilionForms = false;
        let keyFobQuantity = 0;
        let keyFobQuantityValid = true;

        let residentAddress = null;
        let formData = null; // will hold minimal metadata (form_record_id, form_collection)

        let orderSkus = [];
        // 🔍 Inspect each line item
        lineItems.forEach((item, index) => {
            console.log(`-- Line item ${index + 1} --`);
            console.log("Product ID:", item.productId);
            console.log("item.sku:", item.sku);
            console.log("item.quantity", item.quantity);
            console.log("item.physicalProperties:", JSON.stringify(item.physicalProperties, null, 2));
            console.log("item.customTextFields:", JSON.stringify(item.customTextFields, null, 2));
            console.log("item.options:", JSON.stringify(item.options, null, 2));
        });

        // 🔍 Scan line items: figure out which SKUs were bought + find residentAddress + form_record_id
        for (const item of lineItems) {
            const sku =
                (item.sku ||
                (item.physicalProperties && item.physicalProperties.sku) ||
                "").trim();
            orderSkus.push(sku);

            if (sku) {
                // ---- Flags for Residents collection ----
                if (HOA_DUES_SKUS.includes(sku)) {
                    hoaDuesPurchased = true;
                }
                if (REC_DUES_SKUS.includes(sku)) {
                    recDuesPurchased = true;
                }

                // ---- Flags for form collections ----
                if (HOA_T1_T2_FORM_SKUS.includes(sku)) {
                    updateTier1and2Forms = true;
                }
                if (HOA_T3_FORM_SKUS.includes(sku)) {
                    updateTier3Forms = true;
                }
                if (REC_MEMBER_FORM_SKUS.includes(sku)) {
                    updateRecMemberForms = true;
                }
                if (REC_KEY_FOB_FORM_SKUS.includes(sku)) {
                    updateKeyFobForms = true;
                    if (Number.isSafeInteger(item.quantity) && item.quantity > 0) {
                        keyFobQuantity += item.quantity;
                    } else {
                        keyFobQuantityValid = false;
                    }
                }
                if (PAVILION_FORM_SKUS.includes(sku)) {
                    updatePavilionForms = true;
                }
            }

            // ---- residentAddress + minimal form metadata from customTextFields ----
            const topLevelFields = item.customTextFields || [];
            const optionFields =
                (item.options && item.options.customTextFields) || [];

            const allFields = [...topLevelFields, ...optionFields];

            const addressField = allFields.find(
                (f) => f && f.title === "residentAddress" && f.value
            );

            // New small fields we care about
            const recordIdField = allFields.find(
                (f) => f && f.title === "form_record_id" && f.value
            );
            const collectionField = allFields.find(
                (f) => f && f.title === "form_collection" && f.value
            );

            // Optional: backward-compat with older orders that used a big JSON blob
            const formDetailsField = allFields.find(
                (f) => f && f.title === "formDetails" && f.value
            );

            if (addressField) {
                residentAddress = addressField.value;
                console.log("FOUND residentAddress in order:", residentAddress);
            }

            if (!formData) formData = {};

            if (recordIdField) {
                formData.form_record_id = recordIdField.value;
                console.log("FOUND form_record_id in order:", formData.form_record_id);
            }
            if (collectionField) {
                formData.form_collection = collectionField.value;
                console.log("FOUND form_collection in order:", formData.form_collection);
            }

            // Backward-compat: if older orders stored a JSON blob under formDetails,
            // we can still merge it into formData, but this is no longer required
            // for new orders now that we use form_record_id.
            if (formDetailsField && formDetailsField.value) {
                try {
                    const parsed = JSON.parse(formDetailsField.value);
                    console.log("FOUND legacy JSON formDetails in order (parsed):", parsed);
                    formData = {
                        ...(formData || {}),
                        ...parsed
                    };
                } catch (parseErr) {
                    console.warn('Could not parse legacy formDetails JSON from order line item:', parseErr);
                }
            }
        }

        console.log("hoaDuesPurchased:", hoaDuesPurchased);
        console.log("recDuesPurchased:", recDuesPurchased);
        console.log("updateTier1and2Forms:", updateTier1and2Forms);
        console.log("updateTier3Forms:", updateTier3Forms);
        console.log("updateRecMemberForms:", updateRecMemberForms);
        console.log("updateKeyFobForms:", updateKeyFobForms);
        console.log("updatePavilionForms:", updatePavilionForms);

        if (!residentAddress) {
            console.warn(
                "⚠ No residentAddress found in lineItems.customTextFields or options.customTextFields."
            );
            return;
        }

        // If NO dues-related products were purchased, skip Residents update (but we might still update forms)
        if (!hoaDuesPurchased && !recDuesPurchased &&
            !updateTier1and2Forms && !updateTier3Forms &&
            !updateRecMemberForms && !updateKeyFobForms &&
            !updatePavilionForms) {
            console.log(
                "No HOA or Rec-related products in this order; skipping all updates."
            );
            return;
        }

        // Use either the gateway's timestamp if available, or current server time
        const paymentDate = new Date(); // you can also use new Date(event._createdDate) if present
        console.log("Using paymentDate:", paymentDate.toISOString());

        const total = event.totals && event.totals.total;
        const paymentAmount = typeof total === "number" && Number.isFinite(total) && total >= 0
            ? `${event.currency ? `${event.currency} ` : ""}${total}`
            : null;
        if (paymentAmount === null && (hoaDuesPurchased || recDuesPurchased)) {
            console.error("Cannot update payment_notes: paid order has no valid total:", event._id);
        }

        // ---------------- Update Residents collection (hoa_dues_paid / rec_dues_paid) ----------------
        if (hoaDuesPurchased || recDuesPurchased) {
            const queryResult = await wixData.query(RESIDENTS_COLLECTION)
                .eq("full_address", residentAddress) 
                .find();

            console.log("Residents query results:", JSON.stringify(queryResult.items, null, 2));

            if (!queryResult.items.length) {
                console.warn("⚠ No resident found with address:", residentAddress);
            } else {
                const resident = queryResult.items[0];
                console.log("Resident found:", JSON.stringify(resident, null, 2));

                if (hoaDuesPurchased) {
                    resident.hoa_dues_paid = true;
                    try {
                        resident.hoa_dues_paid_date = paymentDate;
                    }
                    catch (err) {
                        console.error("Error setting hoa_dues_paid_date:", err);
                    }
                }
                if (recDuesPurchased) {
                    resident.rec_dues_paid = true;
                }
                if (hoaDuesPurchased || orderSkus.includes("rec-center-resident")) {
                    appendPaymentAmount(resident, paymentAmount);
                }

                console.log("Updating resident with:", {
                    hoa_dues_paid: resident.hoa_dues_paid,
                    rec_dues_paid: resident.rec_dues_paid
                });

                const updatedResident = await wixData.update(RESIDENTS_COLLECTION, resident);
                console.log("Resident update successful:", JSON.stringify(updatedResident, null, 2));
            }
        }

        // ---------------- Update form collections with payment_successful_date ----------------
        const updates = [];
        const emailUpdates = [];

        const getFormInfo = (collectionId) =>
            formData && formData.form_record_id &&
            (!formData.form_collection || formData.form_collection === collectionId)
                ? formData
                : null;

        if (updateTier1and2Forms) {
            updates.push(
                updateCollectionPaymentDate("formSubsHoaDuesTier1and2", residentAddress, paymentDate, formData)
            );
        }

        if (updateTier3Forms) {
            updates.push(
                updateCollectionPaymentDate("FormSubsHoaDuesTier3", residentAddress, paymentDate, formData)
            );
            emailUpdates.push({
                collectionId: "FormSubsHoaDuesTier3",
                residentAddress,
                orderId: event._id,
                skus: orderSkus,
                formInfo: getFormInfo("FormSubsHoaDuesTier3")
            });
        }

        if (updateRecMemberForms) {
            updates.push(
                updateCollectionPaymentDate("formSubsRecMember", residentAddress, paymentDate, formData)
            );
            emailUpdates.push({
                collectionId: "formSubsRecMember",
                residentAddress,
                orderId: event._id,
                skus: orderSkus,
                formInfo: getFormInfo("formSubsRecMember")
            });
        }

        if (updateKeyFobForms) {
            const keyFobFields = {};
            if (keyFobQuantityValid && Number.isSafeInteger(keyFobQuantity)) {
                keyFobFields.form_key_fob_quantity = keyFobQuantity;
            } else {
                console.error("Cannot update form_key_fob_quantity: invalid key-fob quantity in order:", event._id);
            }
            updates.push(
                updateCollectionPaymentDate("formSubsRecNewKeyFob", residentAddress, paymentDate, formData, keyFobFields)
            );
            emailUpdates.push({
                collectionId: "formSubsRecNewKeyFob",
                residentAddress,
                orderId: event._id,
                skus: orderSkus,
                formInfo: getFormInfo("formSubsRecNewKeyFob")
            });
        }

        if (updatePavilionForms) {
            updates.push(
                updateCollectionPaymentDate("formSubsRecReservePavilion", residentAddress, paymentDate, formData)
            );
            emailUpdates.push({
                collectionId: "formSubsRecReservePavilion",
                residentAddress,
                orderId: event._id,
                skus: orderSkus,
                formInfo: getFormInfo("formSubsRecReservePavilion")
            });
        }

        // First, update all payment dates
        if (updates.length > 0) {
            console.log("Running form collection updates...");
            await Promise.all(updates);
        } else {
            console.log("No form collection updates needed for this order.");
        }

        // Then, send all emails (after payment dates are updated)
        if (emailUpdates.length > 0) {
            console.log("Sending rec center emails...");
            for (const emailParams of emailUpdates) {
                try {
                    await emailRecCenterForm(emailParams);
                } catch (emailErr) {
                    console.error(`Failed to send email for ${emailParams.collectionId}:`, emailErr);
                }
            }
        }


        // If a non-resident rec membership was purchased, copy the submitted rec member form
        // into the nonResidentsMainCollection for automatic lookup and dynamic product selection
        try {
            if (orderSkus.includes('rec-center-non-resident')) {
                console.log('Order contains ' + orderSkus.join(', ') + '; copying formSubsRecMember into nonResidentsMainCollection');

                const existingNonResidents = await wixData.query(NON_RESIDENTS_COLLECTION)
                    .eq('full_address', residentAddress)
                    .descending('_createdDate')
                    .limit(1)
                    .find();

                let formRecord = null;

                // Prefer explicit form_record_id if present in order metadata
                if (formData && formData.form_record_id) {
                    try {
                        formRecord = await wixData.get('formSubsRecMember', formData.form_record_id);
                        console.log('Retrieved formSubsRecMember by id:', formRecord && formRecord._id);
                    } catch (getErr) {
                        console.warn('Could not fetch formSubsRecMember by id, will fallback to address query:', getErr);
                    }
                }

                // Fallback: find newest rec member form for this address
                if (!formRecord) {
                    try {
                        const q = await wixData.query('formSubsRecMember')
                            .eq('form_property_address', residentAddress)
                            .descending('_createdDate')
                            .limit(1)
                            .find();
                        if (q && q.items && q.items.length) {
                            formRecord = q.items[0];
                            console.log('Found latest formSubsRecMember by address:', formRecord && formRecord._id);
                        }
                    } catch (qErr) {
                        console.warn('Error querying formSubsRecMember by address:', qErr);
                    }
                }

                if (existingNonResidents.items.length) {
                    const nonResident = existingNonResidents.items[0];
                    nonResident.rec_dues_paid = true;
                    appendPaymentAmount(nonResident, paymentAmount);
                    await wixData.update(NON_RESIDENTS_COLLECTION, nonResident);
                    console.log('Updated existing non-resident record:', nonResident._id);
                } else if (formRecord) {
                    const toInsert = {
                        full_address: formRecord.form_property_address || residentAddress,
                        rec_dues_paid: true,
                        source_form_id: formRecord._id,
                        source_form_collection: 'formSubsRecMember'
                    };
                    appendPaymentAmount(toInsert, paymentAmount);

                    try {
                        const inserted = await wixData.insert(NON_RESIDENTS_COLLECTION, toInsert);
                        console.log('Inserted record into nonResidentsMainCollection from rec member form:', inserted && inserted._id);
                    } catch (insErr) {
                        console.error('Failed to insert into nonResidentsMainCollection:', insErr);
                    }
                } else {
                    console.warn('No rec member form record found to copy for address:', residentAddress);
                }
            }
        } catch (copyErr) {
            console.error('Error while copying rec member form to nonResidentsMainCollection:', copyErr);
        }


        console.log("=== FINISHED wixStores_onOrderPaid SUCCESSFULLY ===");

    } catch (err) {
        console.error("❌ Error inside wixStores_onOrderPaid:", err);
        console.log("=== wixStores_onOrderPaid FAILED ===");
    }
}