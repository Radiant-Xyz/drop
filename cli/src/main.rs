#![feature(async_fn_traits)]

use crate::commands::connect::config::manage_configuration;
use crate::{
    cli::{Cli, Commands},
    commands::connect::config::Config,
    commands::upload,
};
use clap::Parser;
mod cli;
mod commands;
mod logging;
mod manifest;
mod operator_builder;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    crate::logging::configure_logging()?;

    let cli = Cli::parse();

    match cli.command {
        Commands::Connect { name, option } => {
            let mut config = Config::read();
            manage_configuration(&mut config, name, option).await?
        }
        Commands::Upload { info, name } => {
            let config = Config::read();
            let info = info.interactive_configure();
            upload::interface::upload(&info, config, &name).await?;
        }
        Commands::Cas { command } => {
            crate::commands::cas::run_cas_command(command)?;
        }
    };

    Ok(())
}
