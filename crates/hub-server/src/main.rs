use hub_server::{run, run_stdio, ServerConfig};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let stdio = std::env::args().any(|a| a == "--stdio");
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();
    if stdio {
        run_stdio(ServerConfig::from_env()).await
    } else {
        run(ServerConfig::from_env()).await
    }
}
