/**
 * Auto-Generate Monthly Installments Script
 * 
 * This script runs periodically to:
 * 1. Generate new monthly installments for students who:
 *    - Have verified first installment
 *    - Don't have a certificate for that course
 *    - Haven't had a new installment generated for the current month
 * 2. Uses the course fee price for each new installment
 * 3. Sets due date to 7 days from generation
 */

const mongoose = require('../utils/mongooseCompat');
const Fee = require('../models/Fee');
const Course = require('../models/Course');
const Certificate = require('../models/Certificate');
const Enrollment = require('../models/Enrollment');
const moment = require('moment-timezone');
const { sendPushNotification } = require('../utils/pushHelper');
const { isOfferLetterCertificate, isPassoutDateReached } = require('../utils/enrollmentStatusSync');

/**
 * Generate installments for all eligible enrollments
 */
const generateInstallments = async (io) => {
    console.log('🔄 Starting installment generation check...');

    try {
        // Get all Fee records that have at least one verified installment
        const fees = await Fee.find({})
            .populate('course', 'fee title')
            .populate('user', 'name email');

        let generatedCount = 0;

        for (const fee of fees) {
            try {
                // Skip if no course data
                if (!fee.course) {
                    console.log(`⚠️ Skipping fee ${fee._id} - no course data`);
                    continue;
                }

                // Skip if admin manually cleared the fee plan (deleted the challan).
                // Without this, the daily job would regenerate a deleted month.
                if (fee.planCleared) {
                    console.log(`⏭️ Skipping fee ${fee._id} - plan manually cleared by admin`);
                    continue;
                }

                // Check if enrollment is paused
                const enrollment = await Enrollment.findOne({
                    user: fee.user._id || fee.user,
                    course: fee.course._id || fee.course
                });

                if (enrollment && enrollment.isPaused) {
                    console.log(`⏸️ Enrollment for ${fee.user?.name || fee.user} in ${fee.course?.title} is paused - skipping installment generation`);
                    continue;
                }

                // Check if user has a real completion certificate for this course
                // (Offer Letters never stop monthly installments or complete courses.)
                const courseCerts = await Certificate.find({
                    user: fee.user._id || fee.user,
                    course: fee.course._id || fee.course
                });
                const hasCertificate = (courseCerts || []).find(c => !isOfferLetterCertificate(c)) || null;

                if (hasCertificate) {
                    // Fee generation sirf tab rukegi jab certificate RELEASE ho
                    // jaye (passoutDate aa jaye). PassoutDate tak monthly challan
                    // pehle ki tarah generate hoti rahegi.
                    if (isPassoutDateReached(hasCertificate.passoutDate)) {
                        console.log(`✅ User ${fee.user?.name || fee.user} has released certificate for ${fee.course?.title} - skipping`);
                        continue;
                    }
                    console.log(`🎓 User ${fee.user?.name || fee.user} certificate passoutDate abhi door hai - fee generation jaari rahegi (${fee.course?.title})`);
                }

                // Check if first installment is verified
                const firstInstallment = fee.installments[0];
                if (!firstInstallment || firstInstallment.status !== 'verified') {
                    // First installment not verified yet, skip
                    continue;
                }

                // Get the last installment
                const lastInstallment = fee.installments[fee.installments.length - 1];
                if (!lastInstallment) continue;

                // SAFETY CHECK: If the last installment is still pending or submitted,
                // DO NOT generate another one. The student hasn't paid the current one yet
                // (pending) or has uploaded proof that admin hasn't verified yet (submitted).
                if (lastInstallment.status === 'pending' || lastInstallment.status === 'submitted') {
                    continue;
                }

                // Calculate if we need to generate a new installment
                // New installment should be generated when:
                // - 30 days have passed since the last installment's due date
                const lastDueDate = moment.tz(lastInstallment.dueDate, 'Asia/Karachi');
                const now = moment().tz('Asia/Karachi');
                const daysSinceLastDue = now.diff(lastDueDate, 'days');

                // Generate new installment if 25 days have passed since last due date (5 days before next due date)
                if (daysSinceLastDue >= 25) {
                    // Amount = same as the last challan the student actually pays
                    // (monthly plans can be negotiated below/above the course
                    // price). Fall back to the course fee, then first installment.
                    let courseFee = 0;
                    if (lastInstallment.amount > 0) {
                        courseFee = lastInstallment.amount;
                    }

                    if (courseFee === 0 && fee.course.fee) {
                        const parsedFee = parseInt(fee.course.fee.toString().replace(/[^0-9]/g, ''));
                        if (!isNaN(parsedFee) && parsedFee > 0) {
                            courseFee = parsedFee;
                        }
                    }

                    // If can't parse fee, use first installment amount
                    if (courseFee === 0 && firstInstallment.amount > 0) {
                        courseFee = firstInstallment.amount;
                    }

                    if (courseFee === 0) {
                        console.log(`⚠️ Could not determine fee amount for ${fee.course?.title} - skipping new installment`);
                        continue;
                    }

                    // Calculate new due date (Exactly 1 month after the last due date)
                    // This ensures consistency even if the system was down for a few days
                    const newDueDate = lastDueDate.clone().add(1, 'month').toDate();

                    // Create new installment
                    const newInstallmentNumber = fee.installments.length + 1;

                    fee.installments.push({
                        amount: courseFee,
                        dueDate: newDueDate,
                        status: 'pending',
                        slipId: ''
                    });

                    await fee.save();
                    generatedCount++;

                    console.log(`✨ Generated installment #${newInstallmentNumber} for ${fee.user?.name || fee.user} - ${fee.course?.title} (PKR ${courseFee})`);
                    
                    // Notifications
                    const studentId = fee.user._id ? fee.user._id.toString() : fee.user.toString();
                    const notifPayload = {
                        title: 'Monthly Fee Challan Generated',
                        body: `Your monthly fee challan for "${fee.course?.title}" has been generated (PKR ${courseFee}). Please review your fee plan.`,
                        icon: '/logo.png',
                        url: '/student/fees'
                    };

                    // Socket notification (real-time in-app)
                    if (io) {
                        try {
                            io.to(studentId).emit('new_browser_notification', {
                                title: notifPayload.title,
                                message: notifPayload.body,
                                url: notifPayload.url
                            });
                        } catch (e) {
                            console.error('Error emitting fee notification:', e);
                        }
                    }

                    // Web push notification (works even when tab closed)
                    sendPushNotification(studentId, notifPayload);
                }
            } catch (err) {
                console.error(`Error processing fee ${fee._id}:`, err.message);
            }
        }

        console.log(`✅ Installment generation complete. Generated ${generatedCount} new installments.`);
        return generatedCount;
    } catch (error) {
        console.error('❌ Error in generateInstallments:', error);
        throw error;
    }
};

/**
 * Update enrollment isActive status based on fee payments
 * Disable if latest installment is overdue (more than 7 days past due date)
 */
const updateEnrollmentStatus = async () => {
    console.log('🔄 Updating enrollment active status...');

    try {
        const fees = await Fee.find({}).populate('course');
        // Batch-load once — per-fee findOne calls made this phase ~350
        // sequential round-trips (slow + fragile on flaky networks).
        const [enrollments, certificates] = await Promise.all([
            Enrollment.find({}),
            Certificate.find({})
        ]);
        const enrollmentBy = new Map(enrollments.map(e => [`${e.user}|${e.course}`, e]));
        // Only real completion certificates count toward Completed status.
        // Offer Letters must NEVER mark an enrollment/skill as completed.
        const certificateBy = new Map(
            certificates
                .filter(c => !isOfferLetterCertificate(c))
                .map(c => [`${c.user}|${c.course}`, c])
        );
        let updatedCount = 0;

        for (const fee of fees) {
            try {
                const courseKey = fee.course?._id || fee.course;
                // Find the enrollment for this fee
                const enrollment = enrollmentBy.get(`${fee.user}|${courseKey}`);

                if (!enrollment) continue;

                // ── Mirror fees.installments → enrollments.installments ──
                // The generator only appends to the Fee document, so without
                // this the enrollment copy (dashboards, certificate counts,
                // index-based verify/reject sync) drifts out of date. Fees is
                // the source of truth — every payment write path updates it first.
                // Runs BEFORE the certificate gate so completed enrollments
                // stay in sync too.
                let mirrorChanged = false;
                const mirrored = fee.installments.map((inst, idx) => ({
                    installmentNumber: idx + 1,
                    amount: inst.amount,
                    dueDate: inst.dueDate,
                    status: inst.status === 'verified' ? 'verified'
                        : inst.status === 'overdue' ? 'overdue'
                        : 'pending',
                    paymentProof: inst.receiptUrl || null
                }));
                const current = Array.isArray(enrollment.installments) ? enrollment.installments : [];
                const mirrorInSync = current.length === mirrored.length
                    && mirrored.every((m, idx) => {
                        const cur = current[idx];
                        return cur
                            && new Date(cur.dueDate).getTime() === new Date(m.dueDate).getTime()
                            && Number(cur.amount) === Number(m.amount)
                            && cur.status === m.status
                            && (cur.paymentProof || null) === (m.paymentProof || null)
                            && Number(cur.installmentNumber) === Number(m.installmentNumber);
                    });
                if (!mirrorInSync) {
                    enrollment.installments = mirrored;
                    mirrorChanged = true;
                }

                // Check if user has certificate
                const hasCertificate = certificateBy.get(`${fee.user}|${courseKey}`);

                if (hasCertificate) {
                    // Certificate released (passoutDate aa gaya / khali hai) tab hi
                    // enrollment complete hogi. PassoutDate tak student enrolled
                    // rahega — attendance/assignments/tests/fee sab chalte rahenge.
                    const released = isPassoutDateReached(hasCertificate.passoutDate);
                    if (released) {
                        if (enrollment.status !== 'completed') {
                            enrollment.status = 'completed';
                            enrollment.isActive = false;
                            await enrollment.save();
                            updatedCount++;
                            mirrorChanged = false; // persisted with save above
                        } else if (mirrorChanged) {
                            await enrollment.save();
                            updatedCount++;
                            mirrorChanged = false;
                        }
                        continue;
                    }
                    // PassoutDate abhi door hai: agar kisi ne ghalati se completed
                    // kar diya ho to wapas enrolled karo, phir normal fee logic chalao
                    if (enrollment.status === 'completed') {
                        enrollment.status = 'enrolled';
                        enrollment.completedAt = null;
                        await enrollment.save();
                        updatedCount++;
                        mirrorChanged = false; // persisted with save above
                    }
                    // fall through — niche wala normal fee/isActive logic chalta rahega
                }

                // Flip every past-due unpaid installment to 'overdue' — even
                // when the FIRST installment is still unpaid (those students
                // are not active, but their challan is still past due and the
                // admin UI should not show a stale 'pending').
                // Scan ALL installments: breaking at the first past-due one
                // leaves later past-due months stuck at 'pending' forever,
                // which blocks the generation gate (last must not be pending)
                // and stops the monthly chain.
                const now = moment().tz('Asia/Karachi');
                let hasOverdue = false;
                let feeStatusChanged = false;

                for (const inst of fee.installments) {
                    // Lock if ANY installment is not verified and past its due date.
                    // This includes 'pending', 'submitted', 'rejected' statuses.
                    // Student stays locked until admin verifies the payment.
                    if (inst.status !== 'verified') {
                        const dueDate = moment.tz(inst.dueDate, 'Asia/Karachi');
                        if (now.isAfter(dueDate)) {
                            hasOverdue = true;
                            // Update status to 'overdue' only if it's currently 'pending' or 'rejected'
                            if (inst.status === 'pending' || inst.status === 'rejected') {
                                inst.status = 'overdue';
                                feeStatusChanged = true;
                            }
                        }
                    }
                }

                // First installment not verified = never active
                const firstInstallment = fee.installments[0];
                const isFirstVerified = firstInstallment && firstInstallment.status === 'verified';

                // Update enrollment status
                const newIsActive = isFirstVerified && !hasOverdue;
                const enrollmentDirty = mirrorChanged || enrollment.isActive !== newIsActive;
                if (enrollmentDirty) {
                    enrollment.isActive = newIsActive;
                }

                if (feeStatusChanged) {
                    await fee.save(); // Save overdue status changes
                }
                if (enrollmentDirty) {
                    await enrollment.save();
                    updatedCount++;
                }
                if (feeStatusChanged || mirrorChanged) {
                    console.log(`📝 Updated ${enrollment.user} for course ${fee.course?.title} - isActive: ${newIsActive}`);
                }
            } catch (err) {
                console.error(`Error updating enrollment for fee ${fee._id}:`, err.message);
            }
        }

        console.log(`✅ Enrollment status update complete. Updated ${updatedCount} enrollments.`);
        return updatedCount;
    } catch (error) {
        console.error('❌ Error in updateEnrollmentStatus:', error);
        throw error;
    }
};

/**
 * Main function to run both tasks
 */
const runInstallmentJob = async (io = null) => {
    await generateInstallments(io);
    await updateEnrollmentStatus();
};

module.exports = {
    generateInstallments,
    updateEnrollmentStatus,
    runInstallmentJob
};

// Run standalone if called directly
if (require.main === module) {
    require('dotenv').config();

    mongoose.connect(process.env.MONGO_URI)
        .then(async () => {
            console.log('Connected to MongoDB');
            await runInstallmentJob();
            process.exit(0);
        })
        .catch(err => {
            console.error('MongoDB connection error:', err);
            process.exit(1);
        });
}
