package publicevent

import (
	"context"
	"database/sql"
)

const Announcements = "announcements"

// Publish advances a public topic in the same transaction as its business data.
// Only call this for information available to every visitor in the network.
func Publish(ctx context.Context, tx *sql.Tx, mode, topic string) (int64, error) {
	var version int64
	err := tx.QueryRowContext(ctx, `INSERT INTO public_push_versions(mode,topic,version)
		VALUES ($1,$2,1) ON CONFLICT (mode,topic) DO UPDATE
		SET version=public_push_versions.version+1 RETURNING version`, mode, topic).Scan(&version)
	if err != nil {
		return 0, err
	}
	_, err = tx.ExecContext(ctx, "SELECT pg_notify('sprout_public_push_' || md5(current_schema()), '')")
	return version, err
}
