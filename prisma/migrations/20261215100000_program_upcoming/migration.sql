-- Αναμενόμενα προγράμματα: νέα κατάσταση «UPCOMING» (δημοσίευση στο website πριν ανοίξουν οι υποβολές).
ALTER TYPE "ProgramStatus" ADD VALUE IF NOT EXISTS 'UPCOMING' BEFORE 'ACTIVE';
