package events

type Asset struct {
	Symbol       string `json:"symbol"`
	Name         string `json:"name"`
	OracleSymbol string `json:"oracleSymbol"`
}

var eventAssets = []Asset{
	{Symbol: "BTC", Name: "比特币", OracleSymbol: "BTC"},
	{Symbol: "ETH", Name: "以太坊", OracleSymbol: "ETH"},
	{Symbol: "GOLD", Name: "黄金", OracleSymbol: "xyz:GOLD"},
	{Symbol: "SILVER", Name: "白银", OracleSymbol: "xyz:SILVER"},
	{Symbol: "CL", Name: "WTI 原油", OracleSymbol: "xyz:CL"},
}

func symbolValid(symbol string) bool {
	for _, asset := range eventAssets {
		if asset.Symbol == symbol {
			return true
		}
	}
	return false
}

func symbolForOracle(oracle string) string {
	for _, asset := range eventAssets {
		if asset.OracleSymbol == oracle {
			return asset.Symbol
		}
	}
	return ""
}
