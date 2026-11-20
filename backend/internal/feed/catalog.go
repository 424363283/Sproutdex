package feed

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
)

type perpAsset struct {
	Name        string `json:"name"`
	Decimals    int    `json:"szDecimals"`
	MaxLeverage int    `json:"maxLeverage"`
	Delisted    bool   `json:"isDelisted"`
	Isolated    bool   `json:"onlyIsolated"`
	MarginMode  string `json:"marginMode"`
}

type perpMeta struct {
	Universe   []perpAsset `json:"universe"`
	Collateral int         `json:"collateralToken"`
}

type perpDex struct {
	Name string `json:"name"`
}

type catalog struct {
	markets  []Market
	universe map[string][]string
}

func (t *Hyperliquid) loadCatalog(ctx context.Context) (catalog, error) {
	var metas []perpMeta
	var dexs []*perpDex
	var spot struct {
		Tokens []struct {
			Index int    `json:"index"`
			Name  string `json:"name"`
		} `json:"tokens"`
	}
	if err := t.info(ctx, map[string]string{"type": "allPerpMetas"}, &metas); err != nil {
		return catalog{}, fmt.Errorf("perp metadata: %w", err)
	}
	if err := t.info(ctx, map[string]string{"type": "perpDexs"}, &dexs); err != nil {
		return catalog{}, fmt.Errorf("perp dex indexes: %w", err)
	}
	if err := t.info(ctx, map[string]string{"type": "spotMeta"}, &spot); err != nil {
		return catalog{}, fmt.Errorf("collateral metadata: %w", err)
	}
	tokens := map[int]string{0: "USDC"}
	for _, token := range spot.Tokens {
		tokens[token.Index] = token.Name
	}
	return buildCatalog(metas, dexs, tokens)
}

func buildCatalog(metas []perpMeta, dexs []*perpDex, tokens map[int]string) (catalog, error) {
	if len(metas) == 0 || len(metas) != len(dexs) {
		return catalog{}, errors.New("inconsistent perpetual exchange lists")
	}
	result := catalog{universe: make(map[string][]string, len(metas))}
	for dexIndex, meta := range metas {
		dex := ""
		offset := 0
		if dexIndex > 0 {
			if dexs[dexIndex] == nil || dexs[dexIndex].Name == "" {
				return catalog{}, fmt.Errorf("missing perp dex at index %d", dexIndex)
			}
			dex = dexs[dexIndex].Name
			offset = 100000 + 10000*dexIndex
		}
		symbols := make([]string, len(meta.Universe))
		for index, asset := range meta.Universe {
			if asset.Name == "" || (dex != "" && !strings.HasPrefix(asset.Name, dex+":")) {
				return catalog{}, fmt.Errorf("unexpected %q market at index %d in %q", asset.Name, index, dex)
			}
			if asset.Delisted {
				continue
			}
			quote := tokens[meta.Collateral]
			if quote == "" {
				return catalog{}, fmt.Errorf("unknown collateral %d for %q", meta.Collateral, dex)
			}
			symbols[index] = asset.Name
			result.markets = append(result.markets, Market{
				Symbol: asset.Name, AssetID: offset + index, SizeDecimals: asset.Decimals, MaxLeverage: asset.MaxLeverage,
				Dex: dex, Quote: quote, OnlyIsolated: asset.Isolated || asset.MarginMode == "noCross" || asset.MarginMode == "strictIsolated",
			})
		}
		result.universe[dex] = symbols
	}
	if len(result.markets) == 0 {
		return catalog{}, errors.New("perpetual exchange catalog is empty")
	}
	return result, nil
}

func (t *Hyperliquid) pollCategories(ctx context.Context) {
	timer := time.NewTicker(5 * time.Minute)
	defer timer.Stop()
	for ctx.Err() == nil {
		var entries [][2]string
		if err := t.info(ctx, map[string]string{"type": "perpCategories"}, &entries); err == nil {
			categories := make(map[string]string, len(entries))
			for _, entry := range entries {
				if category := strings.ToLower(strings.TrimSpace(entry[1])); category != "" {
					categories[entry[0]] = category
				}
			}
			t.hub.SetCategories(categories)
		}
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
	}
}
