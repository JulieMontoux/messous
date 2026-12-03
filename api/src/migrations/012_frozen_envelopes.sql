-- Enveloppe gelée : budget compté à 0 € (plus de retrait, plus de dépense prévue) jusqu'au dégel
ALTER TABLE envelopes ADD COLUMN IF NOT EXISTS frozen BOOLEAN NOT NULL DEFAULT false;
